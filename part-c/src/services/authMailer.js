import nodemailer from 'nodemailer';

const escapeHtml = (value) => String(value).replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]);

export function createAuthMailer(env = process.env) {
  const configured = Boolean(env.SMTP_HOST && env.SMTP_PORT && env.SMTP_USER && env.SMTP_PASS && env.SMTP_FROM);
  const transporter = configured ? nodemailer.createTransport({
    host: env.SMTP_HOST,
    port: Number(env.SMTP_PORT),
    secure: Number(env.SMTP_PORT) === 465,
    auth: { user: env.SMTP_USER, pass: env.SMTP_PASS },
    connectionTimeout: 8000,
    greetingTimeout: 8000,
    socketTimeout: 12000,
  }) : null;

  async function send({ to, subject, heading, body, code, buttonUrl, buttonText }) {
    if (!transporter) throw new Error('Email delivery is not configured. Set SMTP_HOST, SMTP_PORT, SMTP_USER, SMTP_PASS, and SMTP_FROM.');
    const codeBlock = code ? `<div style="margin:24px 0;padding:16px;text-align:center;border:1px solid #eadfd2;border-radius:10px;background:#fbf8f3;color:#38251a;font-size:28px;font-weight:700;letter-spacing:8px">${escapeHtml(code)}</div><p style="color:#73645a;font-size:13px">This code expires in 10 minutes. Do not share it with anyone.</p>` : '';
    const button = buttonUrl ? `<p style="margin:25px 0"><a href="${escapeHtml(buttonUrl)}" style="display:inline-block;padding:12px 19px;border-radius:8px;background:#76513a;color:#fff;text-decoration:none;font-weight:600">${escapeHtml(buttonText || 'Continue')}</a></p>` : '';
    const html = `<div style="margin:0;padding:35px 12px;background:#f8f6f1;font-family:Arial,sans-serif;color:#38251a"><div style="max-width:520px;margin:auto;padding:34px;border:1px solid #e9e1d7;border-radius:16px;background:#fff"><p style="margin:0;color:#9a7859;font-size:11px;letter-spacing:2px;text-transform:uppercase">Daily Brew Operations</p><h1 style="margin:14px 0 10px;font-size:23px">${escapeHtml(heading)}</h1><p style="color:#5c4f46;line-height:1.6">${escapeHtml(body)}</p>${codeBlock}${button}<p style="margin-top:28px;color:#8a7b70;font-size:12px;line-height:1.6">If you did not request this message, you can ignore it. Daily Brew will never ask for your password or verification code by email.</p></div></div>`;
    await transporter.sendMail({ from: env.SMTP_FROM, to, subject, html, text: `${heading}\n\n${body}${code ? `\n\nYour code: ${code}\nIt expires in 10 minutes.` : ''}${buttonUrl ? `\n\n${buttonText || 'Continue'}: ${buttonUrl}` : ''}` });
  }

  return {
    isConfigured: configured,
    verify: (to, code) => send({ to, subject: 'Verify your Daily Brew email', heading: 'Confirm your email', body: 'Enter this one-time verification code in the Daily Brew registration flow.', code }),
    approved: (to, name, url) => send({ to, subject: 'Your Daily Brew access is approved', heading: 'You are approved', body: `Hello ${name}, your Daily Brew workspace account is approved. Sign in to get started.`, buttonUrl: url, buttonText: 'Sign in' }),
    rejected: (to, name) => send({ to, subject: 'Update on your Daily Brew access request', heading: 'Access request update', body: `Hello ${name}, we are unable to approve your Daily Brew workspace request at this time. Contact your administrator if you need more information.` }),
    reset: (to, code) => send({ to, subject: 'Reset your Daily Brew password', heading: 'Password reset code', body: 'Enter this code in the password reset form to choose a new password.', code }),
    passwordChanged: (to, name) => send({ to, subject: 'Your Daily Brew password was changed', heading: 'Password updated', body: `Hello ${name}, the password for your Daily Brew account was changed. If you did not make this change, contact your workspace administrator immediately.` }),
    securityNotice: (to, name) => send({ to, subject: 'Daily Brew security notice', heading: 'Unusual sign-in activity', body: `Hello ${name}, we blocked a sign-in attempt after repeated failures. If this was not you, contact your workspace administrator.` }),
  };
}
