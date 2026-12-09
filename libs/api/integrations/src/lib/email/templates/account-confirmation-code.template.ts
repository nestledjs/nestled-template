import { TemplateDefinition } from '../email.interface'

export const accountConfirmationCodeTemplate: TemplateDefinition = {
  id: 'account-confirmation-code',
  name: 'Account Confirmation Code',
  description:
    'The 6-digit code that confirms a sensitive account change for an account with no password',
  subject: 'Your {{appName}} confirmation code',
  requiredVariables: ['userName', 'appName', 'confirmationCode', 'codeExpirationMinutes'],
  optionalVariables: ['supportEmail'],

  htmlTemplate: `
    <!DOCTYPE html>
    <html>
    <head>
      <meta charset="utf-8">
      <style>
        body { font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, 'Helvetica Neue', Arial, sans-serif; line-height: 1.6; color: #333; }
        .container { max-width: 600px; margin: 0 auto; padding: 20px; }
        .header { background: linear-gradient(135deg, #667eea 0%, #764ba2 100%); color: white; padding: 30px; text-align: center; border-radius: 10px 10px 0 0; }
        .content { background: white; padding: 30px; border: 1px solid #e1e4e8; border-radius: 0 0 10px 10px; }
        .code { font-family: 'SFMono-Regular', Consolas, 'Liberation Mono', Menlo, monospace; font-size: 32px; letter-spacing: 8px; text-align: center; background: #f3f4f6; border-radius: 8px; padding: 16px; margin: 20px 0; }
        .footer { text-align: center; margin-top: 30px; padding-top: 20px; border-top: 1px solid #e1e4e8; color: #6b7280; font-size: 14px; }
        .alert { background: #fee2e2; border-left: 4px solid #ef4444; padding: 12px; margin: 20px 0; }
      </style>
    </head>
    <body>
      <div class="container">
        <div class="header">
          <h1>Confirm it's you</h1>
        </div>
        <div class="content">
          <p>Hi {{userName}},</p>
          <p>Someone signed in to your {{appName}} account asked to change its security settings. Enter this code to confirm the change:</p>
          <div class="code">{{confirmationCode}}</div>
          <p>The code works once and expires in {{codeExpirationMinutes}} minutes.</p>
          <div class="alert">
            <strong>Wasn't you?</strong> Do not share this code. Nothing changes without it. Sign out of your other sessions from your security settings.
          </div>
          <div class="footer">
            <p>Best regards,<br>The {{appName}} Team</p>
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

Someone signed in to your {{appName}} account asked to change its security settings. Enter this code to confirm the change:

{{confirmationCode}}

The code works once and expires in {{codeExpirationMinutes}} minutes.

Wasn't you? Do not share this code. Nothing changes without it. Sign out of your other sessions from your security settings.

Best regards,
The {{appName}} Team

{{#if supportEmail}}
Need help? Contact us at {{supportEmail}}
{{/if}}
  `.trim(),
}
