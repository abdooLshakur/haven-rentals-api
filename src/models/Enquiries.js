const mongoose = require("mongoose");

const enquirySchema = new mongoose.Schema(
  {
    property_id: { type: mongoose.Schema.Types.ObjectId, ref: "Property", default: null, index: true },
    house_id: { type: mongoose.Schema.Types.ObjectId, ref: "House", default: null, index: true },
    user_id: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
    assigned_agent_id: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
    full_name: { type: String, required: true, trim: true },
    email: { type: String, required: true, lowercase: true, trim: true },
    phone: { type: String, required: true, trim: true },
    message: { type: String, required: true, trim: true },
    // The original `message` remains the visitor's first message. Subsequent
    // inbound/outbound communication is kept here for the staff workspace and
    // the scoped Agent API.
    conversation: [{
      direction: { type: String, enum: ["inbound", "outbound"], required: true },
      channel: { type: String, enum: ["in_app", "email"], required: true },
      message: { type: String, required: true, trim: true, maxlength: 4000 },
      delivery_status: { type: String, enum: ["delivered", "not_delivered"], default: "not_delivered" },
      delivery_reason: { type: String, trim: true, maxlength: 300 },
      sent_at: { type: Date, default: Date.now },
      sent_by_key_id: { type: mongoose.Schema.Types.ObjectId, ref: "AgentApiKey", default: null },
      sent_by_user_id: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
    }],
    status: { type: String, enum: ["new", "contacted", "qualified", "closed", "archived"], default: "new", index: true },
  },
  { timestamps: { createdAt: "date_created", updatedAt: "updated_at" } }
);

enquirySchema.pre("validate", function validateTarget(next) {
  if (!this.property_id && !this.house_id) {
    this.invalidate("property_id", "A property or house is required");
  }
  next();
});

module.exports = mongoose.model("Enquiry", enquirySchema);
