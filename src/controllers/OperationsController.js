const Maintenance = require("../models/MaintenanceRequest");
const Lease = require("../models/Lease");
const Favorite = require("../models/Favorite");
const Notification = require("../models/Notification");
const Property = require("../models/propertymodels");
const House = require("../models/HouseModel");
const Enquiry = require("../models/Enquiries");
const ViewingAppointment = require("../models/TourModel");
const RentalApplication = require("../models/RentalApplication");
const Payment = require("../models/Payment");
const { createNotification } = require("../services/notifications");

const createMaintenance = async (req, res) => {
  const lease = await Lease.findOne({ _id: req.body.lease_id, tenant_id: req.user._id, status: "active" });
  if (!lease) return res.status(400).json({ success: false, message: "An active tenant lease is required" });
  const request = await Maintenance.create({ ...req.body, tenant_id: req.user._id, house_id: lease.house_id });
  await createNotification(lease.landlord_id, "maintenance_request", "New maintenance request", `${req.user.first_name} ${req.user.last_name} reported: ${request.title}.`, "/dashboard/maintenance");
  res.status(201).json({ success: true, data: request });
};

const listMaintenance = async (req, res) => {
  let filter = req.user.role === "tenant" ? { tenant_id: req.user._id } : req.user.role === "agent" ? { assigned_agent_id: req.user._id } : {};
  if (req.user.role === "landlord") {
    const leases = await Lease.find({ landlord_id: req.user._id }).select("_id");
    filter = { lease_id: { $in: leases.map((lease) => lease._id) } };
  }
  if (req.query.status) filter.status = req.query.status;
  const data = await Maintenance.find(filter).populate("house_id", "name location").populate("tenant_id", "first_name last_name phone").sort({ createdAt: -1 });
  res.json({ success: true, data });
};

const updateMaintenance = async (req, res) => {
  const request = await Maintenance.findById(req.params.id).populate("lease_id");
  if (!request) return res.status(404).json({ success: false, message: "Maintenance request not found" });
  const canUpdate = req.user.role === "admin" || request.lease_id.landlord_id.toString() === req.user.id || request.assigned_agent_id?.toString() === req.user.id;
  if (!canUpdate) return res.status(403).json({ success: false, message: "You cannot update this maintenance request" });
  ["status", "assigned_agent_id", "resolution_notes", "priority"].forEach((field) => { if (req.body[field] !== undefined) request[field] = req.body[field]; });
  await request.save();
  await createNotification(request.tenant_id, "maintenance_update", "Maintenance request updated", `${request.title} is now ${request.status.replace("_", " ")}.`, "/dashboard/maintenance");
  res.json({ success: true, data: request });
};

const toggleFavorite = async (req, res) => {
  if (!req.body.property_id && !req.body.house_id) return res.status(400).json({ success: false, message: "A property_id or house_id is required" });
  const filter = { tenant_id: req.user._id, property_id: req.body.property_id || null, house_id: req.body.house_id || null };
  const existing = await Favorite.findOne(filter);
  if (existing) { await existing.deleteOne(); return res.json({ success: true, saved: false }); }
  await Favorite.create(filter);
  res.status(201).json({ success: true, saved: true });
};

const listFavorites = async (req, res) => res.json({ success: true, data: await Favorite.find({ tenant_id: req.user._id }).populate("property_id").populate("house_id") });
const listNotifications = async (req, res) => res.json({ success: true, data: await Notification.find({ recipient_id: req.user._id }).sort({ createdAt: -1 }) });
const markNotificationRead = async (req, res) => {
  const notification = await Notification.findOneAndUpdate({ _id: req.params.id, recipient_id: req.user._id }, { is_read: true }, { new: true });
  if (!notification) return res.status(404).json({ success: false, message: "Notification not found" });
  res.json({ success: true, data: notification });
};
const markAllNotificationsRead = async (req, res) => {
  const result = await Notification.updateMany({ recipient_id: req.user._id, is_read: false }, { is_read: true });
  res.json({ success: true, data: { marked_read: result.modifiedCount } });
};

const listingIdsForUser = async (user, role) => {
  if (role === "admin") return null;
  const query = role === "agent" ? { agent_id: user._id } : { landlord_id: user._id };
  const [properties, houses] = await Promise.all([Property.find(query).select("_id"), House.find(query).select("_id")]);
  return { properties: properties.map((item) => item._id), houses: houses.map((item) => item._id) };
};
const listingFilter = (ids) => !ids ? {} : { $or: [{ property_id: { $in: ids.properties } }, { house_id: { $in: ids.houses } }] };
const statusCounts = async (Model, filter, statuses) => Object.fromEntries(await Promise.all(statuses.map(async (status) => [status, await Model.countDocuments({ ...filter, status })])));
const listingStatusCounts = async (ids) => {
  const records = await Promise.all(["available", "rented", "inactive"].map(async (status) => {
    const propertyFilter = ids ? { _id: { $in: ids.properties }, status } : { status };
    const houseFilter = ids ? { _id: { $in: ids.houses }, status } : { status };
    const [properties, houses] = await Promise.all([Property.countDocuments(propertyFilter), House.countDocuments(houseFilter)]);
    return [status, properties + houses];
  }));
  const total = ids ? ids.properties.length + ids.houses.length : await Promise.all([Property.countDocuments(), House.countDocuments()]).then(([properties, houses]) => properties + houses);
  return { ...Object.fromEntries(records), total };
};

const dashboardAnalytics = async (req, res) => {
  const role = req.activeRole || req.user.role;
  const tenant = role === "tenant";
  const ids = tenant ? null : await listingIdsForUser(req.user, role);
  const related = listingFilter(ids);
  const enquiryFilter = tenant ? { user_id: req.user._id } : role === "agent" ? { assigned_agent_id: req.user._id } : related;
  const viewingFilter = tenant ? { client_id: req.user._id } : role === "agent" ? { agent_id: req.user._id } : related;
  const applicationFilter = tenant ? { tenant_id: req.user._id } : related;
  const landlordLeases = role === "landlord" ? await Lease.find({ landlord_id: req.user._id }).select("_id") : [];
  const maintenanceFilter = tenant ? { tenant_id: req.user._id } : role === "agent" ? { assigned_agent_id: req.user._id } : role === "landlord" ? { lease_id: { $in: landlordLeases.map((lease) => lease._id) } } : {};
  const paymentFilter = tenant ? { tenant_id: req.user._id } : related;
  const now = new Date();

  const [propertyCounts, enquiryCounts, viewingCounts, applicationCounts, maintenanceCounts, paymentCounts, paidTotals, pendingTotals, upcomingViewings] = await Promise.all([
    tenant ? Promise.resolve({ available: 0, rented: 0, inactive: 0, total: 0 }) : listingStatusCounts(ids),
    statusCounts(Enquiry, enquiryFilter, ["new", "contacted", "qualified", "closed"]),
    statusCounts(ViewingAppointment, viewingFilter, ["requested", "confirmed", "reschedule_proposed", "completed"]),
    statusCounts(RentalApplication, applicationFilter, ["submitted", "under_review", "approved", "rejected"]),
    statusCounts(Maintenance, maintenanceFilter, ["open", "assigned", "in_progress", "resolved"]),
    statusCounts(Payment, paymentFilter, ["pending", "submitted", "paid", "overdue"]),
    Payment.aggregate([{ $match: { ...paymentFilter, status: "paid", currency: "NGN" } }, { $group: { _id: null, amount: { $sum: "$amount" } } }]),
    Payment.aggregate([{ $match: { ...paymentFilter, status: { $in: ["pending", "submitted", "overdue"] }, currency: "NGN" } }, { $group: { _id: null, amount: { $sum: "$amount" } } }]),
    ViewingAppointment.countDocuments({ ...viewingFilter, scheduled_at: { $gte: now }, status: { $in: ["requested", "confirmed", "reschedule_proposed"] } }),
  ]);

  res.json({ success: true, data: { role, listings: propertyCounts, enquiries: enquiryCounts, viewings: { ...viewingCounts, upcoming: upcomingViewings }, applications: applicationCounts, maintenance: maintenanceCounts, payments: { ...paymentCounts, paid_amount_ngn: paidTotals[0]?.amount || 0, outstanding_amount_ngn: pendingTotals[0]?.amount || 0 } } });
};

module.exports = { createMaintenance, listMaintenance, updateMaintenance, toggleFavorite, listFavorites, listNotifications, markNotificationRead, markAllNotificationsRead, dashboardAnalytics };
