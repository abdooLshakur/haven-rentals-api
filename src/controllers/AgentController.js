const crypto = require("crypto");
const mongoose = require("mongoose");
const AgentApiKey = require("../models/AgentApiKey");
const AgentAuditLog = require("../models/AgentAuditLog");
const AgentDraft = require("../models/AgentDraft");
const Property = require("../models/propertymodels");
const House = require("../models/HouseModel");
const Enquiry = require("../models/Enquiries");
const ViewingAppointment = require("../models/TourModel");
const RentalApplication = require("../models/RentalApplication");
const MaintenanceRequest = require("../models/MaintenanceRequest");
const Lease = require("../models/Lease");
const { hashKey } = require("../middleware/agentAuth");
const { createNotification } = require("../services/notifications");
const { sendEmail } = require("../services/email");

const AVAILABLE_SCOPES = [
  "properties:read", "enquiries:read", "enquiries:write", "viewings:read",
  "viewings:create", "viewings:propose_reschedule", "enquiries:reply", "applications:read", "maintenance:read", "marketing:drafts",
];

const applyListingIntentFilter = (filter, intent) => {
  if (intent === "sale") filter.listing_intent = "sale";
  if (intent === "rent") filter.$and = [...(filter.$and || []), { $or: [{ listing_intent: "rent" }, { listing_intent: { $exists: false } }] }];
};

const pagination = (query) => ({
  page: Math.min(Math.max(Number.parseInt(query.page, 10) || 1, 1), 100),
  limit: Math.min(Math.max(Number.parseInt(query.limit, 10) || 25, 1), 50),
});
const pageMeta = (page, limit, total) => ({ page, limit, total, pages: Math.ceil(total / limit) });
const withCondition = (filter, condition) => Object.keys(filter).length ? { $and: [filter, condition] } : condition;

const audit = (req, action, outcome, resource = {}, details = {}) => AgentAuditLog.create({
  api_key_id: req.agentKey._id, action, outcome, resource_type: resource.type, resource_id: resource.id?.toString(),
  acting_user_id: req.delegatedUser?._id || null, active_role: req.delegatedContext?.active_role || null,
  ip_address: req.ip, details,
});

const actorRole = (req) => req.delegatedContext?.active_role;
const listingIdsFor = async (user, role) => {
  const query = role === "landlord" ? { landlord_id: user._id } : role === "agent" ? { agent_id: user._id } : null;
  if (!query) return { properties: [], houses: [] };
  const [properties, houses] = await Promise.all([Property.find(query).select("_id"), House.find(query).select("_id")]);
  return { properties: properties.map((item) => item._id), houses: houses.map((item) => item._id) };
};
const relatedListingFilter = ({ properties, houses }) => ({ $or: [{ property_id: { $in: properties } }, { house_id: { $in: houses } }] });
const scopedListingFilter = (req, filter = {}) => {
  const role = actorRole(req);
  if (!role || role === "tenant") return { ...filter, status: "available" };
  if (role === "landlord") return { ...filter, landlord_id: req.delegatedUser._id };
  if (role === "agent") return { ...filter, agent_id: req.delegatedUser._id };
  return filter;
};

const enquiryFilterFor = async (req) => {
  const role = actorRole(req);
  if (role === "tenant") return { user_id: req.delegatedUser._id };
  if (role === "admin") return {};
  const ids = await listingIdsFor(req.delegatedUser, role);
  return role === "agent" ? { assigned_agent_id: req.delegatedUser._id } : relatedListingFilter(ids);
};
const viewingFilterFor = async (req) => {
  const role = actorRole(req);
  if (role === "tenant") return { client_id: req.delegatedUser._id };
  if (role === "admin") return {};
  if (role === "agent") return { agent_id: req.delegatedUser._id };
  return relatedListingFilter(await listingIdsFor(req.delegatedUser, role));
};
const applicationFilterFor = async (req) => {
  const role = actorRole(req);
  if (role === "tenant") return { tenant_id: req.delegatedUser._id };
  if (role === "admin") return {};
  return relatedListingFilter(await listingIdsFor(req.delegatedUser, role));
};
const maintenanceFilterFor = async (req) => {
  const role = actorRole(req);
  if (role === "tenant") return { tenant_id: req.delegatedUser._id };
  if (role === "admin") return {};
  if (role === "agent") return { assigned_agent_id: req.delegatedUser._id };
  const leases = await Lease.find({ landlord_id: req.delegatedUser._id }).select("_id");
  return { lease_id: { $in: leases.map((lease) => lease._id) } };
};

const cleanText = (value, maximum) => typeof value === "string" ? value.trim().slice(0, maximum) : "";
const validEmail = (value) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value);
const validPhone = (value) => /^[+()\d\s-]{7,30}$/.test(value);
const escapeEmailHtml = (value) => String(value || "").replace(/[&<>"']/g, (character) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", "\"": "&quot;", "'": "&#39;" })[character]);

const availableViewingListing = async ({ property_id, house_id }) => {
  if ((property_id && house_id) || (!property_id && !house_id)) return null;
  if (!mongoose.isValidObjectId(property_id || house_id)) return null;
  if (property_id) return Property.findOne({ _id: property_id, status: "available", listing_intent: { $ne: "sale" } });
  return House.findOne({ _id: house_id, status: "available", listing_intent: { $ne: "sale" } });
};

const canCreateViewingForListing = async (req, listing) => {
  const role = actorRole(req);
  if (role === "tenant") return true;
  if (role === "admin") return true;
  if (role === "landlord") return listing.landlord_id?.toString() === req.delegatedUser._id.toString();
  if (role === "agent") return listing.agent_id?.toString() === req.delegatedUser._id.toString();
  return false;
};

const listKeys = async (req, res) => {
  const keys = await AgentApiKey.find({ created_by: req.user._id }).select("-key_hash").sort({ createdAt: -1 });
  res.json({ success: true, data: keys, available_scopes: AVAILABLE_SCOPES });
};

const listAuditLogs = async (req, res) => {
  const { page, limit } = pagination(req.query);
  const filter = {};
  if (req.query.action) filter.action = req.query.action;
  if (req.query.outcome && ["success", "denied", "failed"].includes(req.query.outcome)) filter.outcome = req.query.outcome;
  if (req.query.api_key_id) filter.api_key_id = req.query.api_key_id;
  const [logs, total] = await Promise.all([
    AgentAuditLog.find(filter)
      .populate("api_key_id", "name key_prefix")
      .populate("acting_user_id", "first_name last_name email")
      .sort({ createdAt: -1 }).skip((page - 1) * limit).limit(limit),
    AgentAuditLog.countDocuments(filter),
  ]);
  res.json({ success: true, data: logs, meta: pageMeta(page, limit, total) });
};

const createKey = async (req, res) => {
  const { name, scopes = [], expires_at } = req.body;
  if (!name || !Array.isArray(scopes) || !scopes.length) return res.status(400).json({ success: false, message: "A key name and at least one scope are required" });
  const invalidScopes = scopes.filter((scope) => !AVAILABLE_SCOPES.includes(scope));
  if (invalidScopes.length) return res.status(400).json({ success: false, message: `Invalid scopes: ${invalidScopes.join(", ")}` });
  if (expires_at && Number.isNaN(new Date(expires_at).getTime())) return res.status(400).json({ success: false, message: "expires_at must be a valid date" });
  const rawKey = `hr_ai_${crypto.randomBytes(32).toString("base64url")}`;
  const key = await AgentApiKey.create({ name, key_prefix: rawKey.slice(0, 14), key_hash: hashKey(rawKey), scopes, created_by: req.user._id, expires_at: expires_at || null });
  res.status(201).json({ success: true, message: "Copy this API key now. It will not be shown again.", data: { id: key._id, name: key.name, key: rawKey, key_prefix: key.key_prefix, scopes: key.scopes, expires_at: key.expires_at } });
};

const revokeKey = async (req, res) => {
  const key = await AgentApiKey.findOne({ _id: req.params.id, created_by: req.user._id });
  if (!key) return res.status(404).json({ success: false, message: "Agent API key not found" });
  key.revoked_at = new Date();
  await key.save();
  res.json({ success: true, message: "Agent API key revoked" });
};

const agentCapabilities = async (req, res) => res.json({ success: true, data: { scopes: req.agentKey.scopes, safeguards: ["No payment approval", "No account management", "No outbound marketing sends", "Customer enquiry replies require scoped delegated authority", "All agent calls are audited"] } });

const listProperties = async (req, res) => {
  const { page, limit } = pagination(req.query);
  let filter = scopedListingFilter(req);
  if (req.query.status && ["landlord", "agent", "admin"].includes(actorRole(req))) filter.status = req.query.status;
  if (req.query.location) filter.location = new RegExp(req.query.location, "i");
  if (req.query.area) filter["address.area"] = new RegExp(req.query.area, "i");
  if (req.query.city) filter["address.city"] = new RegExp(req.query.city, "i");
  if (req.query.state) filter["address.state"] = new RegExp(req.query.state, "i");
  applyListingIntentFilter(filter, req.query.listing_intent);
  if (req.query.price_period) filter.price_period = req.query.price_period;
  const minPrice = req.query.min_price || req.query.min_rent;
  const maxPrice = req.query.max_price || req.query.max_rent;
  if (minPrice || maxPrice) {
    filter.valuation = {};
    if (minPrice) filter.valuation.$gte = Number(minPrice);
    if (maxPrice) filter.valuation.$lte = Number(maxPrice);
  }
  if (req.query.min_bedrooms) filter.bedrooms = { $gte: Number(req.query.min_bedrooms) };
  const upperBound = page * limit;
  const [properties, houses, propertyTotal, houseTotal] = await Promise.all([
    Property.find(filter).select("name type location address bedrooms bathrooms valuation listing_intent price_period currency status map_url nearby_landmarks amenities images createdAt").sort({ createdAt: -1 }).limit(upperBound),
    House.find(filter).select("name type location address bedrooms bathrooms valuation listing_intent price_period currency status map_url nearby_landmarks amenities images createdAt").sort({ createdAt: -1 }).limit(upperBound),
    Property.countDocuments(filter),
    House.countDocuments(filter),
  ]);
  const total = propertyTotal + houseTotal;
  await audit(req, "properties.list", "success", {}, { count: total, page, limit });
  const appUrl = (process.env.PUBLIC_APP_URL || "https://haven-rentals-tau.vercel.app").replace(/\/$/, "");
  const serialize = (item, listing_kind) => ({ ...item.toObject(), listing_kind, property_page_url: `${appUrl}/#/home/${item._id}` });
  const listings = [...properties.map((item) => serialize(item, "property")), ...houses.map((item) => serialize(item, "house"))]
    .sort((left, right) => new Date(right.createdAt) - new Date(left.createdAt))
    .slice((page - 1) * limit, page * limit);
  res.json({ success: true, data: listings, meta: pageMeta(page, limit, total) });
};

const listEnquiries = async (req, res) => {
  const { page, limit } = pagination(req.query);
  let filter = await enquiryFilterFor(req);
  if (req.query.status) filter.status = req.query.status;
  if (req.query.search) filter = withCondition(filter, { $or: ["full_name", "email", "phone", "message"].map((field) => ({ [field]: new RegExp(req.query.search, "i") })) });
  const [enquiries, total] = await Promise.all([
    Enquiry.find(filter).select("-email -phone").populate("property_id", "name location").populate("house_id", "name location").sort({ date_created: -1 }).skip((page - 1) * limit).limit(limit),
    Enquiry.countDocuments(filter),
  ]);
  await audit(req, "enquiries.list", "success", {}, { count: total, page, limit });
  res.json({ success: true, data: enquiries, meta: pageMeta(page, limit, total) });
};

const updateEnquiry = async (req, res) => {
  const allowed = ["new", "contacted", "qualified", "closed", "archived"];
  if (!allowed.includes(req.body.status)) return res.status(400).json({ success: false, message: "Choose a valid enquiry status" });
  if (!["landlord", "admin"].includes(actorRole(req))) return res.status(403).json({ success: false, message: "This role cannot update enquiries" });
  const enquiry = await Enquiry.findOneAndUpdate({ _id: req.params.id, ...(await enquiryFilterFor(req)) }, { status: req.body.status }, { new: true });
  if (!enquiry) return res.status(404).json({ success: false, message: "Enquiry not found" });
  await audit(req, "enquiries.update_status", "success", { type: "enquiry", id: enquiry._id }, { status: enquiry.status });
  res.json({ success: true, data: enquiry });
};

const listViewings = async (req, res) => {
  const { page, limit } = pagination(req.query);
  const filter = await viewingFilterFor(req);
  if (req.query.status) filter.status = req.query.status;
  const [viewings, total] = await Promise.all([
    ViewingAppointment.find(filter).select("-email -phone").populate("property_id", "name location").populate("house_id", "name location").sort({ scheduled_at: 1 }).skip((page - 1) * limit).limit(limit),
    ViewingAppointment.countDocuments(filter),
  ]);
  await audit(req, "viewings.list", "success", {}, { count: total, page, limit });
  res.json({ success: true, data: viewings, meta: pageMeta(page, limit, total) });
};

const proposeReschedule = async (req, res) => {
  if (!["landlord", "agent", "admin"].includes(actorRole(req))) return res.status(403).json({ success: false, message: "This role cannot propose a reschedule" });
  const proposed = new Date(req.body.proposed_scheduled_at);
  if (Number.isNaN(proposed.getTime()) || proposed <= new Date()) return res.status(400).json({ success: false, message: "A future proposed_scheduled_at is required" });
  const viewing = await ViewingAppointment.findOne({ _id: req.params.id, ...(await viewingFilterFor(req)) });
  if (!viewing) return res.status(404).json({ success: false, message: "Viewing not found" });
  if (!["requested", "reschedule_proposed"].includes(viewing.status)) return res.status(400).json({ success: false, message: "This viewing cannot be rescheduled" });
  viewing.status = "reschedule_proposed";
  viewing.proposed_scheduled_at = proposed;
  viewing.reschedule_note = req.body.note || "A new viewing time has been proposed.";
  viewing.responded_at = new Date();
  await viewing.save();
  await audit(req, "viewings.propose_reschedule", "success", { type: "viewing", id: viewing._id }, { proposed_scheduled_at: proposed });
  res.json({ success: true, message: "Reschedule proposed. The tenant must accept it.", data: viewing });
};

const createViewingRequest = async (req, res) => {
  const { property_id, house_id } = req.body;
  const scheduled = new Date(req.body.scheduled_at);
  if (Number.isNaN(scheduled.getTime()) || scheduled <= new Date()) {
    return res.status(400).json({ success: false, message: "A future scheduled_at date and time is required" });
  }
  if (scheduled > new Date(Date.now() + 366 * 24 * 60 * 60 * 1000)) {
    return res.status(400).json({ success: false, message: "Viewing time must be within the next 12 months" });
  }
  const listing = await availableViewingListing({ property_id, house_id });
  if (!listing) return res.status(404).json({ success: false, message: "An available rental property was not found" });

  const signedInVisitor = req.delegatedUser;
  const role = actorRole(req);
  if (signedInVisitor && !req.delegatedContext.permissions.some((permission) => permission === "viewings:create" || permission.startsWith("viewings:create:"))) {
    return res.status(403).json({ success: false, message: "The delegated user does not have permission to create viewings" });
  }
  if (signedInVisitor && !(await canCreateViewingForListing(req, listing))) {
    return res.status(404).json({ success: false, message: "An available rental property was not found" });
  }
  // A tenant requests for themselves; staff-side roles can create an assisted
  // request for a visitor only within their authorized listing boundary.
  const selfBooking = role === "tenant";
  const fullName = selfBooking ? `${signedInVisitor.first_name} ${signedInVisitor.last_name}`.trim() : cleanText(req.body.full_name, 120);
  const email = selfBooking ? signedInVisitor.email : cleanText(req.body.email, 254).toLowerCase();
  const phone = selfBooking ? signedInVisitor.phone : cleanText(req.body.phone, 30);
  if (fullName.length < 2 || !validEmail(email) || !validPhone(phone)) {
    return res.status(400).json({ success: false, message: "A valid full_name, email, and phone are required for a viewing request" });
  }

  const appointment = await ViewingAppointment.create({
    ...(property_id ? { property_id: listing._id } : { house_id: listing._id }),
    full_name: fullName,
    email,
    phone,
    client_id: selfBooking ? signedInVisitor._id : null,
    scheduled_at: scheduled,
    notes: cleanText(req.body.note, 1000) || undefined,
    status: "requested",
  });
  await createNotification(listing.landlord_id, "viewing_request", "New viewing request", `${appointment.full_name} requested a viewing.`, "/dashboard/viewings");
  await audit(req, "viewings.create", "success", { type: "viewing", id: appointment._id }, { property_id: property_id || null, house_id: house_id || null, scheduled_at: appointment.scheduled_at, visitor_type: selfBooking ? "tenant" : (signedInVisitor ? "assisted" : "guest") });
  res.status(201).json({ success: true, message: "Viewing request created. The property team must confirm it.", data: { viewing_id: appointment._id, status: appointment.status, property_id: appointment.property_id || null, house_id: appointment.house_id || null, scheduled_at: appointment.scheduled_at } });
};

const replyToEnquiry = async (req, res) => {
  const message = cleanText(req.body.message, 4000);
  const channel = cleanText(req.body.channel, 20);
  if (!message || !["in_app", "email"].includes(channel)) {
    return res.status(400).json({ success: false, message: "A message and channel of in_app or email are required" });
  }
  if (!["landlord", "agent", "admin"].includes(actorRole(req))) {
    return res.status(403).json({ success: false, message: "This role cannot send enquiry replies" });
  }
  const enquiry = await Enquiry.findOne({ _id: req.params.id, ...(await enquiryFilterFor(req)) });
  if (!enquiry) return res.status(404).json({ success: false, message: "Enquiry not found" });

  let delivery = { status: "not_delivered", reason: "No matching Haven delivery channel is available" };
  if (channel === "in_app") {
    if (enquiry.user_id) {
      await createNotification(enquiry.user_id, "enquiry_reply", "New reply to your enquiry", message, "/dashboard/enquiries");
      delivery = { status: "delivered", reason: null };
    } else {
      delivery = { status: "not_delivered", reason: "This guest does not have an in-app Haven account" };
    }
  } else {
    const result = await sendEmail({
      to: enquiry.email,
      subject: "Reply to your Haven enquiry",
      text: `Hello ${enquiry.full_name},\n\n${message}\n\nHaven Rentals`,
      html: `<p>Hello ${escapeEmailHtml(enquiry.full_name)},</p><p>${escapeEmailHtml(message).replace(/\n/g, "<br>")}</p><p>Haven Rentals</p>`,
    });
    delivery = result.sent ? { status: "delivered", reason: null } : { status: "not_delivered", reason: result.reason || "Email delivery failed" };
  }

  enquiry.conversation.push({ direction: "outbound", channel, message, delivery_status: delivery.status, delivery_reason: delivery.reason || undefined, sent_by_key_id: req.agentKey._id, sent_by_user_id: req.delegatedUser._id });
  if (enquiry.status === "new") enquiry.status = "contacted";
  await enquiry.save();
  const latest = enquiry.conversation[enquiry.conversation.length - 1];
  await audit(req, "enquiries.reply", "success", { type: "enquiry", id: enquiry._id }, { channel, delivery_status: delivery.status });
  res.status(201).json({ success: true, message: delivery.status === "delivered" ? "Enquiry reply delivered" : "Enquiry reply saved but was not delivered", data: { enquiry_id: enquiry._id, reply_id: latest._id, channel, delivery_status: delivery.status, delivery_reason: delivery.reason || null, sent_at: latest.sent_at } });
};

const listApplications = async (req, res) => {
  const { page, limit } = pagination(req.query);
  const filter = await applicationFilterFor(req);
  if (req.query.status) filter.status = req.query.status;
  const [applications, total] = await Promise.all([
    RentalApplication.find(filter).select("-documents -monthly_income -employer_name").populate("tenant_id", "first_name last_name").populate("property_id", "name location").populate("house_id", "name location").sort({ createdAt: -1 }).skip((page - 1) * limit).limit(limit),
    RentalApplication.countDocuments(filter),
  ]);
  await audit(req, "applications.list", "success", {}, { count: total, page, limit });
  res.json({ success: true, data: applications, meta: pageMeta(page, limit, total) });
};

const listMaintenance = async (req, res) => {
  const { page, limit } = pagination(req.query);
  const filter = await maintenanceFilterFor(req);
  if (req.query.status) filter.status = req.query.status;
  const [requests, total] = await Promise.all([
    MaintenanceRequest.find(filter).populate("house_id", "name location").populate("tenant_id", "first_name last_name").sort({ createdAt: -1 }).skip((page - 1) * limit).limit(limit),
    MaintenanceRequest.countDocuments(filter),
  ]);
  await audit(req, "maintenance.list", "success", {}, { count: total, page, limit });
  res.json({ success: true, data: requests, meta: pageMeta(page, limit, total) });
};

const createDraft = async (req, res) => {
  const { type, enquiry_id, subject, message } = req.body;
  if (!["marketing_follow_up", "customer_care_reply"].includes(type) || !subject || !message) return res.status(400).json({ success: false, message: "A valid type, subject, and message are required" });
  if (!["landlord", "admin"].includes(actorRole(req))) return res.status(403).json({ success: false, message: "This role cannot create marketing drafts" });
  if (enquiry_id && !(await Enquiry.exists({ _id: enquiry_id, ...(await enquiryFilterFor(req)) }))) return res.status(404).json({ success: false, message: "Enquiry not found" });
  const draft = await AgentDraft.create({ type, enquiry_id: enquiry_id || null, subject, message, created_by_key_id: req.agentKey._id });
  await audit(req, "marketing.create_draft", "success", { type: "agent_draft", id: draft._id }, { draft_type: type });
  res.status(201).json({ success: true, message: "Draft saved for human approval. Nothing has been sent.", data: draft });
};

module.exports = { AVAILABLE_SCOPES, listKeys, listAuditLogs, createKey, revokeKey, agentCapabilities, listProperties, listEnquiries, updateEnquiry, listViewings, createViewingRequest, proposeReschedule, replyToEnquiry, listApplications, listMaintenance, createDraft };
