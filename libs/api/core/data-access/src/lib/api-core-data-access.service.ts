import { BadRequestException, Injectable, OnModuleDestroy, OnModuleInit } from '@nestjs/common'
import { Prisma, PrismaClient } from '@nestled-template/api/prisma'
import { DATABASE_MODELS } from '@nestled-template/shared/sdk'
import { CorePagingInput } from './dto/core-paging.input'
import { PrismaPg } from '@prisma/adapter-pg'
import { assertTestDatabaseIsLocal } from './test-database-guard'
import { databaseSsl } from './database-ssl'

// `take` was previously passed to Prisma unbounded, so a caller could ask for the entire table in
// one request. The ceiling matches the admin data browser's export limit, which is the largest
// legitimate page this API serves. A tighter per-caller limit needs to know who is asking, which
// this layer cannot see today.
const MAX_TAKE = 50_000

// `orderBy` reaches Prisma as `{ [orderBy]: orderDirection }`. Sorting is not selection, but sorting
// by a column the caller cannot read still leaks its ordering — including columns removed from the
// GraphQL schema by `@graphqlOmit`. DATABASE_MODELS is generated with those fields already stripped,
// so the union of its field names is a ready-made allow-list that cannot drift from the schema.
let sortableFieldNames: Set<string> | undefined

const getSortableFieldNames = (): Set<string> => {
  sortableFieldNames ??= new Set(
    DATABASE_MODELS.flatMap(model => model.fields.map(field => field.name)),
  )
  return sortableFieldNames
}

const clampTake = (take: number): number => {
  if (!Number.isFinite(take) || take < 0) return 0
  return Math.min(Math.trunc(take), MAX_TAKE)
}

// Falls back to `id` rather than throwing: an unknown column is far more likely to be a stale
// client than an attack, and Prisma would reject it anyway. The point is that a name absent from
// every model never reaches Prisma, so it cannot be used to probe for columns outside the schema.
//
// Known gap: the allow-list is the union across all models, not the model being queried, because
// `filter()` is called from generated code that does not pass its model name. So a name that is
// real on some *other* model (`emailValidated` while listing ApiToken) still reaches Prisma and
// throws instead of falling back. That is a 500 on a stale client rather than a leak — GraphQL
// introspection already publishes which fields each type has, so it is no oracle — but it does not
// match the fallback this function otherwise promises. Closing it means threading the model name
// in from the generator; tracked in nestledjs/nestled.
const resolveOrderBy = (orderBy: string): string =>
  getSortableFieldNames().has(orderBy) ? orderBy : 'id'

// `searchFields` reaches Prisma as `{ [field]: { contains } }`. A name the caller cannot read must
// never get there: counting the rows that match a substring recovers the column one character at a
// time, `@graphqlOmit` columns included. The lists come from DATABASE_MODELS, which is generated
// without omitted fields. Like the sort allow-list they are the union across models (the generated
// callers do not pass their model), which is exact as long as no omitted column shares its name
// with a readable one; the spec checks that against schema.prisma.
let textFieldNames: Set<string> | undefined

const getTextFieldNames = (): Set<string> => {
  textFieldNames ??= new Set(
    DATABASE_MODELS.flatMap(model =>
      model.fields
        .filter(field => field.kind === 'scalar' && field.type === 'String' && !field.isList)
        .map(field => field.name),
    ),
  )
  return textFieldNames
}

// The fields a search term is matched against. A name no model exposes (unknown, or omitted from
// the API) is refused. A readable field that is not text (a Boolean, a date, a relation) cannot be
// matched with `contains`, so it is left out: clients that offer every column as a search field
// keep working.
const resolveSearchFields = (searchFields: readonly string[]): string[] => {
  const readable = getSortableFieldNames()
  const text = getTextFieldNames()
  if (searchFields.some(field => typeof field !== 'string' || !readable.has(field))) {
    throw new BadRequestException('searchFields names a field that cannot be searched')
  }
  return searchFields.filter(field => text.has(field))
}

type PrismaClientWithQueryEvents = PrismaClient & {
  $on(event: 'query', callback: (event: Prisma.QueryEvent) => void): void
}

function createAdapter() {
  const connectionString = process.env['DATABASE_URL'] || ''
  // A test process never reaches a remote database (see test-database-guard).
  assertTestDatabaseIsLocal(connectionString)

  const usePgBouncer = process.env['PGBOUNCER_ENABLED'] === 'true'

  // Pass PoolConfig to PrismaPg - it manages its own Pool internally
  // This avoids connection management conflicts that can cause ECONNREFUSED errors
  return new PrismaPg({
    connectionString,
    // Auto-detects SSL for cloud databases (Heroku, Railway, AWS RDS); see databaseSsl.
    ssl: databaseSsl(connectionString),
    max: usePgBouncer ? 5 : 30,
    idleTimeoutMillis: usePgBouncer ? 10000 : 30000,
  })
}

// NODE_ENV as the API build compiled it in: webpack replaces this expression with the build's mode,
// so a production build reads `production` here whatever the variable says at run time.
const BUILT_NODE_ENV = process.env['NODE_ENV']

/**
 * Should every query be printed with its parameters (LOG_PRISMA_QUERIES=true)? Never when
 * NODE_ENV=production, or in a production build of the API: the parameters are the data itself
 * (addresses, password hashes, token hashes), and a production log is read by more people than the
 * database is. Asked there, it warns once and stays off. COUNT_PRISMA_QUERIES is not affected: it
 * counts and prints nothing.
 */
export function logsPrismaQueries(
  env: NodeJS.ProcessEnv = process.env,
  warn: (message: string) => void = message => console.warn(message),
  builtNodeEnv: string | undefined = BUILT_NODE_ENV,
): boolean {
  if (env['LOG_PRISMA_QUERIES'] !== 'true') return false
  if (env['NODE_ENV'] !== 'production' && builtNodeEnv !== 'production') return true
  warn(
    'LOG_PRISMA_QUERIES=true is ignored when NODE_ENV=production: query parameters contain user ' +
      'data and must not reach production logs. Unset it to silence this warning.',
  )
  return false
}

@Injectable()
export class ApiCoreDataAccessService
  extends PrismaClient
  implements OnModuleInit, OnModuleDestroy
{
  constructor() {
    const adapter = createAdapter()

    const config: Prisma.PrismaClientOptions = {
      adapter,
      log:
        process.env['LOG_PRISMA_QUERIES'] === 'true' ||
        process.env['COUNT_PRISMA_QUERIES'] === 'true'
          ? [{ emit: 'event', level: 'query' }]
          : [{ emit: 'event', level: 'warn' }],
    }

    super(config)
    this.queryCount = 0
  }

  public queryCount: number

  public async onModuleDestroy(): Promise<void> {
    await this.$disconnect()
  }

  public async onModuleInit(): Promise<void> {
    await this.$connect()
    const queryEventClient = this as PrismaClientWithQueryEvents

    if (logsPrismaQueries()) {
      queryEventClient.$on('query', async e => {
        console.log(`QUERY: ${e.query} \n\nPARAMS: ${e.params}\n\n\n`)
      })
    }

    if (process.env['COUNT_PRISMA_QUERIES'] == 'true') {
      queryEventClient.$on('query', async () => {
        this.queryCount++
      })
    }
  }

  filter<T extends Record<string, unknown>>(
    // Generated List inputs add their own typed `filters`; the base class deliberately does not.
    input: CorePagingInput & { filters?: Record<string, unknown> } = {},
  ): {
    skip: number
    take: number
    where?: T
    orderBy: { [key: string]: 'asc' | 'desc' }
  } {
    const {
      search = '',
      searchFields = [],
      take = 20,
      skip = 0,
      orderBy = 'id',
      orderDirection = 'asc',
      filters = {},
    } = input

    const trimmedSearch = search.trim()
    const andConditions: unknown[] = []

    if (Object.keys(filters).length > 0) {
      andConditions.push(filters)
    }

    // Only a search term makes the fields reach the query, so only then are they checked: a list
    // load that carries a stored selection and no term is never refused.
    const textFields = trimmedSearch ? resolveSearchFields(searchFields) : []

    if (textFields.length > 0) {
      const terms = trimmedSearch.includes(' ')
        ? trimmedSearch.split(' ')
        : [trimmedSearch].filter(Boolean)
      const searchFilters = terms.map(term => ({
        OR: textFields.map(field => ({
          [field]: { contains: term, mode: Prisma.QueryMode.insensitive },
        })),
      }))
      andConditions.push(...searchFilters)
    }

    const whereInput: Record<string, unknown> | undefined =
      andConditions.length > 0 ? { AND: andConditions } : undefined

    return {
      skip,
      take: clampTake(take),
      where: whereInput as T | undefined,
      orderBy: { [resolveOrderBy(orderBy)]: orderDirection },
    }
  }
}
