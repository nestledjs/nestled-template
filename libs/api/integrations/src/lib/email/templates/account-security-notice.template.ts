import { TemplateDefinition } from '../email.interface'

export const accountSecurityNoticeTemplate: TemplateDefinition = {
  id: 'account-security-notice',
  name: 'Account Security Notice',
  description:
    'Tells the account owner about a security-relevant change: an email change request, or access removed when a provider sign-in proved the address',
  subject: '{{noticeTitle}}',
  requiredVariables: ['userName', 'appName', 'noticeTitle', 'noticeBody'],
  optionalVariables: ['supportEmail', 'securityUrl'],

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
        .footer { text-align: center; margin-top: 30px; padding-top: 20px; border-top: 1px solid #e1e4e8; color: #6b7280; font-size: 14px; }
        .alert { background: #fee2e2; border-left: 4px solid #ef4444; padding: 12px; margin: 20px 0; }
      </style>
    </head>
    <body>
      <div class="container">
        <div class="header">
          <h1>{{noticeTitle}}</h1>
        </div>
        <div class="content">
          <p>Hi {{userName}},</p>
          <p>{{noticeBody}}</p>
          <div class="alert">
            <strong>Wasn't you?</strong> Reset your password and contact our support team: your account may be compromised.
          </div>
          <div class="footer">
            <p>Best regards,<br>The {{appName}} Team</p>
            {{#if supportEmail}}
            <p>Need help? Contact us at <a href="mailto:{{supportEmail}}">{{supportEmail}}</a></p>
            {{/if}}
            {{#if securityUrl}}
            <p><a href="{{securityUrl}}">Review your account security settings</a></p>
            {{/if}}
          </div>
        </div>
      </div>
    </body>
    </html>
  `,

  textTemplate: `
Hi {{userName}},

{{noticeBody}}

Wasn't you? Reset your password and contact our support team: your account may be compromised.

Best regards,
The {{appName}} Team

{{#if supportEmail}}
Need help? Contact us at {{supportEmail}}
{{/if}}

{{#if securityUrl}}
Review your account security settings: {{securityUrl}}
{{/if}}
  `.trim(),
}
