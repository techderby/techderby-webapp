import { readFileSync } from 'node:fs';

const OTP_PATTERN = /^\d{6}$/;
function escapeHtml(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

const logo = {
  filename:'techderby-logo.webp', cid:'techderby-logo', contentType:'image/webp',
  content:readFileSync(new URL('./techderbywhitelogo.webp',import.meta.url)).toString('base64'),
  encoding:'base64'
};

// Only pass sanitized HTML or escaped template content here.
export function brandedUpdate(subject, content, label = 'Tech Derby community update') {
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<style>@media only screen and (max-width:480px){.pad{padding:22px 18px!important}.title{font-size:26px!important;line-height:32px!important}}</style></head>
<body style="margin:0;background:#eef2f7;font-family:Arial,'Helvetica Neue',sans-serif">
<table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background:#eef2f7">
<tr><td align="center" style="padding:32px 12px">
<table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width:640px;background:#ffffff;border-radius:20px;overflow:hidden;box-shadow:0 12px 36px rgba(15,23,42,0.12)">
<tr><td style="height:5px;background:#0ea5e9;font-size:0;line-height:0">&nbsp;</td></tr>
<tr><td class="pad" style="background:#0f172a;padding:28px 36px;color:#ffffff">
<img src="cid:techderby-logo" width="150" alt="Tech Derby" style="display:block;width:150px;max-width:100%;height:auto;border:0;color:#ffffff"></td></tr>
<tr><td class="pad" style="padding:38px 36px;color:#475569;font-size:16px;line-height:26px;overflow-wrap:anywhere">
<p style="margin:0 0 12px;color:#0284c7;font-size:12px;line-height:18px;font-weight:800;letter-spacing:1.7px;text-transform:uppercase">${escapeHtml(label)}</p>
<h1 class="title" style="margin:0 0 18px;color:#0f172a;font-size:34px;line-height:42px;font-weight:800">${escapeHtml(subject)}</h1>
${content}</td></tr>
<tr><td class="pad" style="background:#0f172a;padding:26px 36px">
<p style="margin:0 0 8px;color:#ffffff;font-size:14px;line-height:21px;font-weight:700">Learn. Connect. Build Derby's tech future.</p>
<p style="margin:0;color:#94a3b8;font-size:12px;line-height:19px">&copy; Tech Derby &middot; <a href="https://techderby.org" style="color:#38bdf8;text-decoration:none">Visit our website</a></p></td></tr>
</table></td></tr></table></body></html>`;
  return {html,attachments:[logo]};
}

export function renderOtpEmail(template, variables) {
  const name = String(variables.name ?? 'there').trim().slice(0, 120) || 'there';
  const code = String(variables.code ?? '').trim();
  const requestedExpiry = Number(variables.expiresInMinutes ?? 10);
  if (!Number.isFinite(requestedExpiry)) throw new Error('expiresInMinutes must be a number');
  const expiresInMinutes = Math.min(30, Math.max(1, Math.floor(requestedExpiry)));
  if (!OTP_PATTERN.test(code)) throw new Error('code must be a six-digit number');

  const isRegistration = template === 'lms-registration-otp';
  const subject = isRegistration ? 'Verify your Tech Derby LMS account' : 'Reset your Tech Derby LMS password';
  const purpose = isRegistration ? 'complete your registration' : 'reset your password';
  const safeName = escapeHtml(name);
  const safeCode = escapeHtml(code);
  const text = `Hello ${name},\n\nUse verification code ${code} to ${purpose}. It expires in ${expiresInMinutes} minutes.\n\nIf you did not request this, you can ignore this email.\n\nTech Derby`;
  const body = `<p>Hello ${safeName},</p><p>Use this code to ${purpose}:</p>
<p style="padding:16px;background:#f8fafc;border:1px solid #e2e8f0;border-radius:12px;text-align:center;font-size:28px;font-weight:bold;letter-spacing:4px;color:#0f172a">${safeCode}</p>
<p>This code expires in <strong>${expiresInMinutes} minutes</strong>. If you didn't request it, you can ignore this email.</p>`;
  return { subject, text, ...brandedUpdate(isRegistration ? 'Verify your account' : 'Reset your password',body,'Tech Derby LMS') };
}

export function buildPasswordResetEmail(input) {
  const safeName = escapeHtml(input.displayName);
  const safeProjectName = escapeHtml(input.projectName);
  const safeResetUrl = escapeHtml(input.resetUrl);
  const safeExpiry = escapeHtml(input.expiresInMinutes);
  const subject = `Reset your ${input.projectName} password`;

  const text = [
    `Hi ${input.displayName},`,
    '',
    `We received a request to reset your ${input.projectName} password.`,
    `Open this secure link to choose a new password: ${input.resetUrl}`,
    '',
    `This link expires in ${input.expiresInMinutes} minutes.`,
    "If you didn't request this, you can ignore this email.",
  ].join('\n');

  if (input.projectName === 'Tech Derby') {
    const body = `<p>Hi ${safeName},</p><p>We received a request to reset your password. This link expires in ${safeExpiry} minutes.</p>
<p><a href="${safeResetUrl}" style="display:inline-block;padding:14px 24px;background:#f97316;color:#0f172a;border-radius:10px;font-weight:bold;text-decoration:none">Reset my password</a></p>
<p style="word-break:break-all">Or copy this link into your browser: ${safeResetUrl}</p>
<p>If you didn't request this, you can ignore this email.</p>`;
    return {subject,text,...brandedUpdate('Reset your password',body,'Tech Derby account')};
  }

  const html = `<!DOCTYPE html>
<html lang="en">
<head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head>
<body style="margin:0;padding:0;background:#0f172a;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;">
  <table width="100%" cellpadding="0" cellspacing="0" style="background:#0f172a;padding:40px 16px;">
    <tr><td align="center">
      <table width="100%" style="max-width:520px;background:#1e293b;border-radius:16px;overflow:hidden;border:1px solid rgba(255,255,255,0.08);">
        <tr><td style="height:4px;background:linear-gradient(90deg,#0ea5e9,#f97316);"></td></tr>
        <tr><td style="padding:36px 36px 0;">
          <p style="margin:0 0 8px;font-size:22px;font-weight:900;color:#ffffff;">${safeProjectName}</p>
          <p style="margin:0;font-size:13px;color:rgba(255,255,255,0.4);">Password reset request</p>
        </td></tr>
        <tr><td style="padding:28px 36px;">
          <p style="margin:0 0 16px;font-size:15px;color:rgba(255,255,255,0.85);">Hi ${safeName},</p>
          <p style="margin:0 0 24px;font-size:14px;line-height:1.6;color:rgba(255,255,255,0.6);">We received a request to reset your ${safeProjectName} password. Click the button below to choose a new one. This link expires in <strong style="color:rgba(255,255,255,0.8);">${safeExpiry} minutes</strong>.</p>
          <table cellpadding="0" cellspacing="0" style="margin:0 0 24px;">
            <tr><td style="border-radius:10px;background:#f97316;">
              <a href="${safeResetUrl}" style="display:inline-block;padding:14px 32px;font-size:14px;font-weight:700;color:#ffffff;text-decoration:none;">Reset my password</a>
            </td></tr>
          </table>
          <p style="margin:0 0 8px;font-size:12px;color:rgba(255,255,255,0.35);">Or copy this link into your browser:</p>
          <p style="margin:0 0 24px;font-size:11px;color:rgba(255,255,255,0.3);word-break:break-all;">${safeResetUrl}</p>
          <p style="margin:0;font-size:12px;color:rgba(255,255,255,0.3);">If you didn't request this, you can safely ignore this email.</p>
        </td></tr>
        <tr><td style="padding:20px 36px;border-top:1px solid rgba(255,255,255,0.06);">
          <p style="margin:0;font-size:11px;color:rgba(255,255,255,0.2);">&copy; ${new Date().getFullYear()} ${safeProjectName}</p>
        </td></tr>
      </table>
    </td></tr>
  </table>
</body>
</html>`;

  return { subject, text, html };

}
