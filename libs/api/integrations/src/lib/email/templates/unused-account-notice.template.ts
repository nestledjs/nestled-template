import { TemplateDefinition } from '../email.interface'

/**
 * Sent once by the unused-account sweep when it deactivates an account that never verified its
 * email and was not used after the day it signed up. The link verifies the email and reactivates
 * the account; the code does the same where the app asks for it.
 */
export const unusedAccountNoticeTemplate: TemplateDefinition = {
  id: 'unused-account-notice',
  name: 'Unused Account Notice',
  description:
    'Sent when an unused, unverified account is deactivated: a link to keep it, and its deletion date',
  subject: 'We deactivate unused {{appName}} accounts: click to keep yours',
  requiredVariables: ['userName', 'appName', 'keepAccountUrl', 'deletionDate'],
  optionalVariables: ['verificationCode', 'codeExpirationHours', 'supportEmail'],

  htmlTemplate: `
    <!DOCTYPE html>
    <html>
    <head>
      <meta charset="utf-8">
      <style>
        body { font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, 'Helvetica Neue', Arial, sans-serif; line-height: 1.6; color: #333; }
        .container { max-width: 600px; margin: 0 auto; padding: 20px; }
        .content { background: white; padding: 30px; border: 1px solid #e1e4e8; border-radius: 10px; }
        .button { display: inline-block; padding: 14px 30px; background: #10b981; color: white !important; text-decoration: none; border-radius: 6px; font-weight: 600; margin: 20px 0; }
        .footer { text-align: center; margin-top: 30px; padding-top: 20px; border-top: 1px solid #e1e4e8; color: #6b7280; font-size: 14px; }
      </style>
    </head>
    <body>
      <div class="container">
        <div class="content">
          <p>Hi {{userName}},</p>

          <p>You signed up for {{appName}} but haven't confirmed your email address or used your account since. We deactivate accounts like that, so we have deactivated yours.</p>

          <p>If you want to keep it, click the button below. That confirms your email address and turns your account back on, and you can sign in as usual.</p>

          <div style="text-align: center;">
            <a href="{{keepAccountUrl}}" class="button">Keep my account</a>
          </div>

          <p>Or copy and paste this link into your browser:</p>
          <p style="background: #f3f4f6; padding: 10px; border-radius: 4px; word-break: break-all; font-size: 14px;">
            {{keepAccountUrl}}
          </p>

          {{#if verificationCode}}
          <p>You can also enter this code on the {{appName}} sign-in page{{#if codeExpirationHours}} within {{codeExpirationHours}} hours{{/if}}:</p>
          <p style="text-align: center; font-size: 28px; font-weight: 700; letter-spacing: 6px; font-family: ui-monospace, Menlo, monospace;">{{verificationCode}}</p>
          {{/if}}

          <p>If you do nothing, we will delete the account and anything in it on {{deletionDate}}.</p>

          <p>If you didn't sign up for {{appName}}, you can ignore this email.</p>

          <div class="footer">
            <p>The {{appName}} Team</p>
            {{#if supportEmail}}
            <p>Need help? Contact us at <a href="mailto:{{supportEmail}}">{{supportEmail}}</a></p>
            {{/if}}
          </div>
        </div>
      </div>
    </body>
    </html>
  `,

  textTemplate: `
Hi {{userName}},

You signed up for {{appName}} but haven't confirmed your email address or used your account since. We deactivate accounts like that, so we have deactivated yours.

If you want to keep it, open this link. That confirms your email address and turns your account back on, and you can sign in as usual:

{{keepAccountUrl}}

{{#if verificationCode}}
You can also enter this code on the {{appName}} sign-in page{{#if codeExpirationHours}} within {{codeExpirationHours}} hours{{/if}}: {{verificationCode}}
{{/if}}

If you do nothing, we will delete the account and anything in it on {{deletionDate}}.

If you didn't sign up for {{appName}}, you can ignore this email.

The {{appName}} Team

{{#if supportEmail}}
Need help? Contact us at {{supportEmail}}
{{/if}}
  `.trim(),
}
