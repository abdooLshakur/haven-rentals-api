const nodemailer = require("nodemailer");
const { Resend } = require("resend");

const resendConfigured = () => Boolean(process.env.RESEND_API_KEY && (process.env.RESEND_FROM || process.env.EMAIL_FROM));
const smtpConfigured = () => Boolean(process.env.SMTP_HOST && process.env.SMTP_USER && process.env.SMTP_PASS && process.env.EMAIL_FROM);

let transporter;
let resend;

const getTransporter = () => {
  if (!transporter) {
    transporter = nodemailer.createTransport({
      host: process.env.SMTP_HOST,
      port: Number(process.env.SMTP_PORT || 587),
      secure: process.env.SMTP_SECURE === "true",
      auth: { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS },
    });
  }
  return transporter;
};

const getResend = () => {
  if (!resend) resend = new Resend(process.env.RESEND_API_KEY);
  return resend;
};

const sendWithResend = async ({ to, subject, text, html }) => {
  const { data, error } = await getResend().emails.send({
    from: process.env.RESEND_FROM || process.env.EMAIL_FROM,
    to: [to],
    subject,
    text,
    html,
  });
  if (error) return { sent: false, provider: "resend", reason: error.message || "Resend rejected the email" };
  return { sent: true, provider: "resend", message_id: data?.id || null };
};

const sendWithSmtp = async ({ to, subject, text, html }) => {
  await getTransporter().sendMail({ from: process.env.EMAIL_FROM, to, subject, text, html });
  return { sent: true, provider: "smtp" };
};

// Resend is the preferred transactional email provider. SMTP remains a
// backward-compatible fallback for existing development installations.
const sendEmail = async (message) => {
  try {
    if (resendConfigured()) return await sendWithResend(message);
    if (smtpConfigured()) return await sendWithSmtp(message);
    return { sent: false, reason: "Resend or SMTP is not configured" };
  } catch (error) {
    console.error("Email delivery failed:", error.message);
    return { sent: false, provider: resendConfigured() ? "resend" : "smtp", reason: error.message };
  }
};

module.exports = { sendEmail };
