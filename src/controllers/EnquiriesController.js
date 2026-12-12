const Enquiry = require("../models/Enquiries");
const Property = require("../models/propertymodels");
const House = require("../models/HouseModel");
const User = require("../models/UserModel");
const { userRoles } = require("../services/accessControl");
const { emitEnquiryCreated } = require("../services/agentEvents");
const { createNotification } = require("../services/notifications");
const { sendEmail } = require("../services/email");

const escapeHtml = (value) => String(value || "").replace(/[&<>"']/g, (character) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", "\"": "&quot;", "'": "&#39;" })[character]);

const validateTarget = async ({ property_id, house_id }) => {
  if (!property_id && !house_id) return "A property_id or house_id is required";
  if (property_id && !(await Property.exists({ _id: property_id }))) return "Property not found";
  if (house_id && !(await House.exists({ _id: house_id }))) return "Rental unit not found";
  return null;
};

const createEnquiry = async (req, res) => {
  try {
    const { full_name, email, phone, message, property_id, house_id } = req.body;
    if (!full_name || !email || !phone || !message) return res.status(400).json({ success: false, message: "Name, email, phone, and message are required" });
    const targetError = await validateTarget({ property_id, house_id });
    if (targetError) return res.status(400).json({ success: false, message: targetError });
    const listing = property_id ? await Property.findById(property_id) : await House.findById(house_id);
    // If a listing has a Haven agent, make them responsible from the first
    // enquiry so the delegated agent route cannot see unrelated messages.
    const assignedAgent = listing?.agent_id ? await User.findOne({ _id: listing.agent_id, is_active: true }) : null;
    const enquiry = await Enquiry.create({
      ...req.body,
      user_id: req.user?._id,
      assigned_agent_id: assignedAgent?._id || null,
      conversation: [{ direction: "inbound", channel: "in_app", message }],
    });

    const landlord = listing?.landlord_id && await User.findOne({ _id: listing.landlord_id, is_active: true });
    const responsibleUser = assignedAgent || landlord;
    const activeRole = assignedAgent ? "agent" : (userRoles(landlord).includes("landlord") ? "landlord" : null);
    // Do not delay or fail the visitor's successful enquiry if the assistant
    // service is offline. The event contains no customer contact details; the
    // assistant must read the scoped record through the Agent API.
    void emitEnquiryCreated({ enquiry, responsibleUser, activeRole });
    res.status(201).json({ success: true, message: "Enquiry created successfully", data: enquiry });
  } catch (error) {
    res.status(400).json({ success: false, message: "Failed to create enquiry", error: error.message });
  }
};

const listEnquiries = async (req, res) => {
  const filter = req.user.role === "admin" ? {} : { $or: [{ assigned_agent_id: req.user._id }] };
  if (req.user.role === "landlord") {
    const [properties, houses] = await Promise.all([Property.find({ landlord_id: req.user._id }).select("_id"), House.find({ landlord_id: req.user._id }).select("_id")]);
    filter.$or = [{ property_id: { $in: properties.map((item) => item._id) } }, { house_id: { $in: houses.map((item) => item._id) } }];
  }
  if (req.query.status) filter.status = req.query.status;
  const enquiries = await Enquiry.find(filter).populate("property_id", "name location").populate("house_id", "name location").populate("assigned_agent_id", "first_name last_name").sort({ date_created: -1 });
  res.json({ success: true, data: enquiries });
};

const canManageEnquiry = async (enquiry, user) => {
  if (user.role === "admin") return true;
  if (user.role === "agent") return enquiry.assigned_agent_id?.toString() === user.id;
  if (user.role !== "landlord") return false;
  if (enquiry.property_id) return Boolean(await Property.exists({ _id: enquiry.property_id, landlord_id: user._id }));
  if (enquiry.house_id) return Boolean(await House.exists({ _id: enquiry.house_id, landlord_id: user._id }));
  return false;
};

const updateEnquiry = async (req, res) => {
  const enquiry = await Enquiry.findById(req.params.id);
  if (!enquiry) return res.status(404).json({ success: false, message: "Enquiry not found" });
  if (!(await canManageEnquiry(enquiry, req.user))) return res.status(404).json({ success: false, message: "Enquiry not found" });
  if (req.body.status) {
    const statuses = ["new", "contacted", "qualified", "closed", "archived"];
    if (!statuses.includes(req.body.status)) return res.status(400).json({ success: false, message: "Choose a valid enquiry status" });
    enquiry.status = req.body.status;
  }
  if (req.body.assigned_agent_id) {
    if (!["admin", "landlord"].includes(req.user.role)) return res.status(403).json({ success: false, message: "Only a landlord or administrator can assign an agent" });
    const agent = await User.findOne({ _id: req.body.assigned_agent_id, role: "agent", is_active: true });
    if (!agent) return res.status(404).json({ success: false, message: "Active agent not found" });
    enquiry.assigned_agent_id = agent._id;
  }
  await enquiry.save();
  res.json({ success: true, message: "Enquiry updated successfully", data: enquiry });
};

// Human replies use the same persisted conversation history and truthful
// channel delivery status as agent replies, but remain ordinary account
// actions rather than Agent API actions.
const replyToEnquiry = async (req, res) => {
  const enquiry = await Enquiry.findById(req.params.id);
  if (!enquiry) return res.status(404).json({ success: false, message: "Enquiry not found" });
  if (!(await canManageEnquiry(enquiry, req.user))) return res.status(404).json({ success: false, message: "Enquiry not found" });

  const message = String(req.body.message || "").trim();
  const channel = String(req.body.channel || "").trim();
  if (!message || message.length > 4000 || !["in_app", "email"].includes(channel)) {
    return res.status(400).json({ success: false, message: "Provide a reply of up to 4,000 characters and choose in_app or email" });
  }

  let delivery = { status: "not_delivered", reason: "No matching Haven delivery channel is available" };
  if (channel === "in_app") {
    if (enquiry.user_id) {
      await createNotification(enquiry.user_id, "enquiry_reply", "New reply to your enquiry", message, "/dashboard/enquiries");
      delivery = { status: "delivered", reason: null };
    } else {
      delivery = { status: "not_delivered", reason: "This visitor does not have a linked Haven account" };
    }
  } else {
    const result = await sendEmail({
      to: enquiry.email,
      subject: "Reply to your Haven enquiry",
      text: `Hello ${enquiry.full_name},\n\n${message}\n\nHaven Rentals`,
      html: `<p>Hello ${escapeHtml(enquiry.full_name)},</p><p>${escapeHtml(message).replace(/\n/g, "<br>")}</p><p>Haven Rentals</p>`,
    });
    delivery = result.sent ? { status: "delivered", reason: null } : { status: "not_delivered", reason: result.reason || "Email delivery failed" };
  }

  enquiry.conversation.push({
    direction: "outbound", channel, message,
    delivery_status: delivery.status,
    delivery_reason: delivery.reason || undefined,
    sent_by_user_id: req.user._id,
  });
  if (enquiry.status === "new") enquiry.status = "contacted";
  await enquiry.save();
  const reply = enquiry.conversation[enquiry.conversation.length - 1];
  res.status(201).json({ success: true, message: delivery.status === "delivered" ? "Reply delivered" : "Reply saved but was not delivered", data: { enquiry_id: enquiry._id, reply_id: reply._id, channel, delivery_status: delivery.status, delivery_reason: delivery.reason || null, sent_at: reply.sent_at } });
};

module.exports = { createEnquiry, listEnquiries, updateEnquiry, replyToEnquiry };
