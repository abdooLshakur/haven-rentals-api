const crypto = require("crypto");
const { createDelegationToken } = require("../middleware/auth");
const { verifiedContext } = require("./accessControl");

const eventEndpoint = () => {
  if (process.env.AI_ASSISTANT_EVENTS_URL) return process.env.AI_ASSISTANT_EVENTS_URL;
  if (!process.env.AI_ASSISTANT_URL) return null;
  try {
    return new URL("/events/enquiry-created", process.env.AI_ASSISTANT_URL).toString();
  } catch (_) {
    return null;
  }
};

// This is deliberately best-effort. A visitor's enquiry must not fail just
// because the external assistant is unavailable. The recipient agent can use
// the event id to deduplicate any retry it performs on its own side.
const emitEnquiryCreated = async ({ enquiry, responsibleUser, activeRole }) => {
  const endpoint = eventEndpoint();
  const sharedSecret = process.env.AI_ASSISTANT_SHARED_SECRET;
  if (!endpoint || !sharedSecret || !responsibleUser || !activeRole) return { sent: false, reason: "Assistant event delivery is not configured" };

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 8000);
  const eventId = `enquiry-${enquiry._id}-${crypto.randomUUID()}`;
  try {
    const delegationToken = createDelegationToken(responsibleUser, activeRole, null, null);
    const response = await fetch(endpoint, {
      method: "POST",
      signal: controller.signal,
      headers: {
        "Content-Type": "application/json",
        "X-Haven-Integration-Secret": sharedSecret,
        "Idempotency-Key": eventId,
      },
      body: JSON.stringify({
        event: "enquiry.created",
        event_id: eventId,
        occurred_at: new Date().toISOString(),
        enquiry_id: enquiry._id.toString(),
        context: verifiedContext(responsibleUser, activeRole),
        delegation_token: delegationToken,
      }),
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    console.info("[haven-agent-event] enquiry-created delivered.");
    return { sent: true };
  } catch (error) {
    console.warn(`[haven-agent-event] enquiry-created delivery failed: ${error.name || "Error"} ${error.message || ""}`);
    return { sent: false, reason: "Assistant event delivery failed" };
  } finally {
    clearTimeout(timeout);
  }
};

module.exports = { emitEnquiryCreated };
