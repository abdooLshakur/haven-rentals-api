const mongoose = require("mongoose");

const contactMessageSchema = new mongoose.Schema(
  {
    full_name: { type: String, required: true, trim: true },
    email: { type: String, required: true, lowercase: true, trim: true },
    phone: { type: String, trim: true },
    subject: { type: String, required: true, trim: true },
    message: { type: String, required: true, trim: true },
    status: { type: String, enum: ["new", "in_progress", "resolved"], default: "new", index: true },
    support_delivery_status: { type: String, enum: ["pending", "delivered", "not_delivered", "not_configured"], default: "pending" },
    acknowledgement_delivery_status: { type: String, enum: ["not_requested", "pending", "delivered", "not_delivered"], default: "not_requested" },
  },
  { timestamps: true }
);

module.exports = mongoose.model("ContactMessage", contactMessageSchema);
