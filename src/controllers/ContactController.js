const ContactMessage = require("../models/ContactMessage");
const { sendEmail } = require("../services/email");

const escapeHtml = (value) => String(value || "").replace(/[&<>"']/g, (character) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", "\"": "&quot;", "'": "&#39;" })[character]);

const createContactMessage = async (req, res) => {
  try {
    const { full_name, email, subject, message } = req.body;
    if (!full_name || !email || !subject || !message) {
      return res.status(400).json({ success: false, message: "Name, email, subject, and message are required" });
    }
    const contactMessage = await ContactMessage.create(req.body);
    const supportInbox = String(process.env.SUPPORT_INBOX_EMAIL || "").trim();

    // A contact request is always persisted first. Email delivery is helpful
    // operationally, but an unavailable provider must never lose the message.
    if (supportInbox) {
      const supportDelivery = await sendEmail({
        to: supportInbox,
        subject: `New Haven contact: ${contactMessage.subject}`,
        text: `New contact message\n\nFrom: ${contactMessage.full_name}\nEmail: ${contactMessage.email}\nPhone: ${contactMessage.phone || "Not supplied"}\nTopic: ${contactMessage.subject}\n\n${contactMessage.message}`,
        html: `<h2>New Haven contact message</h2><p><strong>From:</strong> ${escapeHtml(contactMessage.full_name)}<br><strong>Email:</strong> ${escapeHtml(contactMessage.email)}<br><strong>Phone:</strong> ${escapeHtml(contactMessage.phone || "Not supplied")}<br><strong>Topic:</strong> ${escapeHtml(contactMessage.subject)}</p><p>${escapeHtml(contactMessage.message).replace(/\n/g, "<br>")}</p>`,
      });
      contactMessage.support_delivery_status = supportDelivery.sent ? "delivered" : "not_delivered";
    } else {
      contactMessage.support_delivery_status = "not_configured";
    }

    if (process.env.CONTACT_ACKNOWLEDGEMENT_EMAIL === "true") {
      const acknowledgement = await sendEmail({
        to: contactMessage.email,
        subject: "We received your Haven message",
        text: `Hello ${contactMessage.full_name},\n\nThank you for contacting Haven. Our team has received your message and will get back to you soon.\n\nHaven Rentals`,
        html: `<p>Hello ${escapeHtml(contactMessage.full_name)},</p><p>Thank you for contacting Haven. Our team has received your message and will get back to you soon.</p><p>Haven Rentals</p>`,
      });
      contactMessage.acknowledgement_delivery_status = acknowledgement.sent ? "delivered" : "not_delivered";
    }
    await contactMessage.save();
    res.status(201).json({ success: true, message: "Your message has been received", data: contactMessage });
  } catch (error) {
    res.status(400).json({ success: false, message: "We could not send your message", error: error.message });
  }
};

const listContactMessages = async (req, res) => {
  const messages = await ContactMessage.find().sort({ createdAt: -1 });
  res.json({ success: true, data: messages });
};

module.exports = { createContactMessage, listContactMessages };
