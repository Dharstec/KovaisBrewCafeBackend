/* ─────────────────────────────────────────────────────────────────────
   Outgoing e-mail (password reset links).

   Set up with EMAIL_USER and EMAIL_PASS, the same Gmail account and app
   password the old OTP e-mails used. Another SMTP server works with
   EMAIL_HOST and EMAIL_PORT. EMAIL_FROM changes the sender line.
   ───────────────────────────────────────────────────────────────────── */
const nodemailer = require('nodemailer');

let transport = null;

function isConfigured() {
  return Boolean(process.env.EMAIL_USER && process.env.EMAIL_PASS);
}

function getTransport() {
  if (!transport) {
    const port = parseInt(process.env.EMAIL_PORT, 10) || 465;
    transport = nodemailer.createTransport({
      host:   process.env.EMAIL_HOST || 'smtp.gmail.com',
      port,
      secure: port === 465,
      auth:   { user: process.env.EMAIL_USER, pass: process.env.EMAIL_PASS }
    });
  }
  return transport;
}

async function send({ to, subject, text, html }) {
  const from = process.env.EMAIL_FROM || `"Kovai's Brew Café" <${process.env.EMAIL_USER}>`;
  return getTransport().sendMail({ from, to, subject, text, html });
}

// Called through this object (mailer.send), so tests can replace them.
module.exports = { isConfigured, send };
