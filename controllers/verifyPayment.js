import axios from "axios";
import crypto from "crypto";

import CheckoutSession from "../models/CheckoutSession.js";
import CheckoutDetails from "../models/CheckoutDetails.js";
import Project from "../models/Project.js";
import House from "../models/House.js";
import PreOrder from "../models/PreOrder.js";

import { createNotification } from "./notificationServices.js";
import { recordLedgerEntry } from "./ledgerService.js";
import { createOrdersForSession } from "./orderService.js";


/*
|--------------------------------------------------------------------------
| Shared helpers
|--------------------------------------------------------------------------
*/

// Verify that the successful Paystack transaction matches the session.
const validatePaystackPayment = (session, paystackData) => {
  if (!session || !paystackData) {
    return {
      valid: false,
      message: "Payment session or Paystack transaction is missing."
    };
  }

  if (paystackData.status !== "success") {
    return {
      valid: false,
      message: "Payment was not successful."
    };
  }

  if (
    String(paystackData.reference) !==
    String(session.paymentReference)
  ) {
    return {
      valid: false,
      message: "Payment reference does not match."
    };
  }

  if (
    Number(paystackData.amount) !==
    Number(session.amountInKobo)
  ) {
    return {
      valid: false,
      message: "Payment amount does not match."
    };
  }

  if (
    String(paystackData.currency).toUpperCase() !==
    String(session.currency).toUpperCase()
  ) {
    return {
      valid: false,
      message: "Payment currency does not match."
    };
  }

  return { valid: true };
};


// Get the financial breakdown saved when the checkout session was created.
const getLedgerPaymentBreakdown = (session, paystackData) => {
  const paidAt = paystackData.paid_at
    ? new Date(paystackData.paid_at)
    : new Date();

  return {
    // Total amount charged to the customer, including fee markup.
    grossAmount: Number(session.amountInKobo) / 100,

    // Amount belonging to the vendor before platform and gateway fees.
    vendorAmount:
      Number(session.vendorAmountInKobo ?? 0) / 100,

    // Vendor amount plus Styyze platform fee.
    subtotal:
      Number(session.subtotalInKobo ?? 0) / 100,

    // Styyze platform fee.
    platformFee:
      Number(session.platformFeeInKobo ?? 0) / 100,

    // Estimated Paystack fee markup collected from the customer.
    paystackFeeMarkup:
      Number(session.paystackFeeMarkupInKobo ?? 0) / 100,

    // Actual Paystack processing fee returned by Paystack.
    processingFee:
      Number(paystackData.fees ?? 0) / 100,

    rate: session.feeRate ?? null,
    paidAt
  };
};


// Make sure the session is marked successful only once.
const markSessionSuccessful = async (session) => {
  return CheckoutSession.findOneAndUpdate(
    {
      _id: session._id,
      paymentStatus: { $in: ["pending", "cancelled"] }
    },
    {
      $set: { paymentStatus: "success" }
    },
    { new: true }
  );
};


// Cancel other pending sessions belonging to the same preorder.
const cancelOtherPreOrderSessions = async (preorderId, reference) => {
  await CheckoutSession.updateMany(
    {
      preorderId,
      paymentReference: { $ne: reference },
      paymentStatus: "pending"
    },
    {
      $set: { paymentStatus: "cancelled" }
    }
  );
};


// Cancel other pending sessions belonging to the same project.
const cancelOtherProjectSessions = async (projectId, reference) => {
  await CheckoutSession.updateMany(
    {
      projectId,
      paymentReference: { $ne: reference },
      paymentStatus: "pending"
    },
    {
      $set: { paymentStatus: "cancelled" }
    }
  );
};


/*
|--------------------------------------------------------------------------
| Ledger helpers
|--------------------------------------------------------------------------
*/

const recordProjectLedger = async (session, paystackData) => {
  const houseId =
    session.houseId || paystackData.metadata?.houseId;

  if (!houseId) {
    throw new Error(
      `No house found for payment ${session.paymentReference}`
    );
  }

  const breakdown = getLedgerPaymentBreakdown(
    session,
    paystackData
  );

  return recordLedgerEntry({
    houseId,
    source: "project",
    sourceId: session.projectId,
    transactionReference: session.paymentReference,

    ...breakdown
  });
};


const recordOrderLedger = async (
  session,
  order,
  paystackData
) => {
  const houseId =
    session.houseId || paystackData.metadata?.houseId;

  if (!houseId) {
    throw new Error(
      `No house found for payment ${session.paymentReference}`
    );
  }

  const breakdown = getLedgerPaymentBreakdown(
    session,
    paystackData
  );

  return recordLedgerEntry({
    houseId,
    source: "order",
    sourceId: order._id,
    transactionReference: session.paymentReference,

    ...breakdown
  });
};


/*
|--------------------------------------------------------------------------
| Project payment helper
|--------------------------------------------------------------------------
*/

const markProjectPaid = (projectId, reference, paidAt) =>
  Project.findOneAndUpdate(
    {
      _id: projectId,
      paymentStatus: { $ne: "paid" }
    },
    {
      $set: {
        paymentStatus: "paid",
        paidAt,
        paymentReference: reference
      }
    },
    { new: true }
  );


/*
|--------------------------------------------------------------------------
| Order finalisation
|--------------------------------------------------------------------------
*/

const finalizeOrderPayment = async (session, paystackData) => {
  await PreOrder.findByIdAndUpdate(
    session.preorderId,
    { status: "paid" }
  );

  await CheckoutDetails.findOneAndUpdate(
    { preorderId: session.preorderId },
    { status: "paid" }
  );

  const results = await createOrdersForSession(
    session,
    paystackData
  );

  if (!Array.isArray(results) || results.length !== 1) {
    console.error(
      `Expected 1 order for payment ${session.paymentReference}, got ${
        Array.isArray(results) ? results.length : "invalid result"
      }. Ledger entry skipped.`
    );

    return {
      orders: Array.isArray(results)
        ? results.map((result) => result.order).filter(Boolean)
        : [],
      duplicate: false
    };
  }

  const { order, created } = results[0];

  if (!order) {
    throw new Error(
      `Order creation returned no order for payment ${session.paymentReference}`
    );
  }

  // A preorder may already have been fulfilled by a different payment.
  const duplicate =
    !created &&
    String(order.paymentReference) !==
      String(session.paymentReference);

  /*
   * Record the ledger entry even for a duplicate payment because
   * Paystack has collected the money. The ledger service should enforce
   * idempotency using transactionReference + source.
   */
  await recordOrderLedger(session, order, paystackData);

  if (duplicate) {
    console.warn(
      `Duplicate payment ${session.paymentReference} for preorder ${session.preorderId}: already paid, refund needed.`
    );
  }

  return {
    orders: [order],
    duplicate
  };
};


/*
|--------------------------------------------------------------------------
| Paystack API helper
|--------------------------------------------------------------------------
*/

const verifyWithPaystack = async (reference) => {
  const response = await axios.get(
    `https://api.paystack.co/transaction/verify/${encodeURIComponent(reference)}`,
    {
      headers: {
        Authorization: `Bearer ${process.env.PAYSTACK_SECRET_KEY}`
      }
    }
  );

  return response.data.data;
};


/*
|--------------------------------------------------------------------------
| Verify ordinary preorder payment
|--------------------------------------------------------------------------
*/

export const verifyPayment = async (req, res) => {
  try {
    const { reference } = req.params;

    if (!reference) {
      return res.status(400).json({
        success: false,
        message: "Reference is required."
      });
    }

    const session = await CheckoutSession.findOne({
      paymentReference: reference
    });

    if (!session) {
      return res.status(404).json({
        success: false,
        message: "Checkout session not found."
      });
    }

    // Project payments use their own verification flow.
    if (session.projectId) {
      return verifyProjectPayment(req, res);
    }

    if (!session.preorderId) {
      return res.status(400).json({
        success: false,
        message: "Invalid checkout session type."
      });
    }

    const data = await verifyWithPaystack(reference);

    const validation = validatePaystackPayment(session, data);

    if (!validation.valid) {
      return res.status(400).json({
        success: false,
        message: validation.message
      });
    }

    // If already successful, retry finalisation in case an earlier
    // attempt failed after Paystack confirmed the payment.
    if (session.paymentStatus === "success") {
      let healed = { orders: [], duplicate: false };

      try {
        healed = await finalizeOrderPayment(session, data);
      } catch (finalizeError) {
        console.error(
          "Order finalisation failed:",
          finalizeError.message
        );
      }

      return res.status(200).json({
        success: true,
        message: "Payment already verified.",
        type: "order",
        preorderId: session.preorderId,
        orders: healed.orders
      });
    }

    if (!["pending", "cancelled"].includes(session.paymentStatus)) {
      return res.status(400).json({
        success: false,
        message: "This payment session is no longer pending."
      });
    }

    // Atomically mark this session successful.
    const updatedSession = await markSessionSuccessful(session);

    if (!updatedSession) {
      const latestSession = await CheckoutSession.findById(
        session._id
      );

      if (latestSession?.paymentStatus === "success") {
        return res.status(200).json({
          success: true,
          message: "Payment already verified.",
          type: "order",
          preorderId: session.preorderId
        });
      }

      return res.status(409).json({
        success: false,
        message: "Payment session could not be updated."
      });
    }

    let result = {
      orders: [],
      duplicate: false
    };

    try {
      result = await finalizeOrderPayment(updatedSession, data);
    } catch (finalizeError) {
      console.error(
        "Order finalisation failed:",
        finalizeError.message
      );
    }

    await cancelOtherPreOrderSessions(
      session.preorderId,
      reference
    );

    if (result.duplicate) {
      return res.status(409).json({
        success: false,
        message:
          "This order has already been paid for. Please contact support about the duplicate payment."
      });
    }

    return res.status(200).json({
      success: true,
      message:
        result.orders.length > 0
          ? "Payment verified successfully."
          : "Payment verified. Your order is being finalised.",
      type: "order",
      preorderId: session.preorderId,
      orders: result.orders,
      session: updatedSession
    });

  } catch (error) {
    console.error(
      error?.response?.data || error.message
    );

    return res.status(500).json({
      success: false,
      message: error.message
    });
  }
};


/*
|--------------------------------------------------------------------------
| Verify project payment
|--------------------------------------------------------------------------
*/

export const verifyProjectPayment = async (req, res) => {
  try {
    const { reference } = req.params;

    if (!reference) {
      return res.status(400).json({
        success: false,
        message: "Payment reference is required."
      });
    }

    const session = await CheckoutSession.findOne({
      paymentReference: reference
    });

    if (!session) {
      return res.status(404).json({
        success: false,
        message: "Project payment session not found."
      });
    }

    if (!session.projectId) {
      return res.status(400).json({
        success: false,
        message: "This reference is not associated with a project payment."
      });
    }

    const data = await verifyWithPaystack(reference);

    const validation = validatePaystackPayment(session, data);

    if (!validation.valid) {
      return res.status(400).json({
        success: false,
        message: validation.message
      });
    }

    // Avoid creating a second ledger entry for an already processed
    // payment. The ledger service should also enforce idempotency.
    if (session.paymentStatus === "success") {
      return res.status(200).json({
        success: true,
        message: "Project payment already verified.",
        data: {
          projectId: session.projectId,
          paymentStatus: session.paymentStatus
        }
      });
    }

    if (!["pending", "cancelled"].includes(session.paymentStatus)) {
      return res.status(400).json({
        success: false,
        message: "This payment session is no longer pending."
      });
    }

    const project = await Project.findById(session.projectId);

    if (!project) {
      return res.status(404).json({
        success: false,
        message: "Associated project not found."
      });
    }

    if (
      project.paymentStatus === "paid" ||
      project.status === "paid"
    ) {
      return res.status(409).json({
        success: false,
        message: "Project has already been paid for."
      });
    }

    const updatedSession = await markSessionSuccessful(session);

    if (!updatedSession) {
      const latestSession = await CheckoutSession.findById(
        session._id
      );

      if (latestSession?.paymentStatus === "success") {
        return res.status(200).json({
          success: true,
          message: "Project payment already verified."
        });
      }

      return res.status(409).json({
        success: false,
        message: "Payment session could not be updated."
      });
    }

    const paidAt = data.paid_at
      ? new Date(data.paid_at)
      : new Date();

    const paidProject = await markProjectPaid(
      project._id,
      reference,
      paidAt
    );

    /*
     * Record the transaction even if another payment has already paid
     * the project. In that case, the second payment needs investigation
     * and potentially a refund.
     */
    try {
      await recordProjectLedger(updatedSession, data);
    } catch (ledgerError) {
      console.error(
        "Project ledger entry failed:",
        ledgerError.message
      );
    }

    if (!paidProject) {
      console.warn(
        `Duplicate payment ${reference} for project ${project._id}: already paid, refund needed.`
      );

      return res.status(409).json({
        success: false,
        message:
          "This project has already been paid for. Please contact support about the duplicate payment."
      });
    }

    await cancelOtherProjectSessions(
      project._id,
      reference
    );

    return res.status(200).json({
      success: true,
      message: "Project payment verified successfully.",
      data: {
        projectId: project._id,
        paymentReference: reference,
        paymentStatus: updatedSession.paymentStatus,

        // Amount paid by the customer, including the fee markup.
        amount: updatedSession.amountInKobo / 100,

        // Vendor/project amount, excluding Styyze and Paystack markups.
        vendorAmount:
          Number(updatedSession.vendorAmountInKobo ?? 0) / 100,

        subtotal:
          Number(updatedSession.subtotalInKobo ?? 0) / 100,

        platformFee:
          Number(updatedSession.platformFeeInKobo ?? 0) / 100,

        paystackFeeMarkup:
          Number(updatedSession.paystackFeeMarkupInKobo ?? 0) / 100,

        currency: updatedSession.currency
      }
    });

  } catch (error) {
    console.error(
      "Project payment verification error:",
      error.response?.data || error.message
    );

    return res.status(500).json({
      success: false,
      message:
        error.response?.data?.message ||
        error.message ||
        "Failed to verify project payment."
    });
  }
};


/*
|--------------------------------------------------------------------------
| Paystack webhook
|--------------------------------------------------------------------------
*/

export const paystackWebhook = async (req, res) => {
  console.log("Paystack webhook received.");

  try {
    const signature = req.headers["x-paystack-signature"];

    if (!req.rawBody || !signature) {
      return res.status(400).send(
        "Missing webhook signature or raw body."
      );
    }

    const secretKey = process.env.PAYSTACK_SECRET_KEY;

    if (!secretKey) {
      console.error("PAYSTACK_SECRET_KEY is not configured.");

      return res.status(500).send(
        "Payment configuration error."
      );
    }

    const hash = crypto
      .createHmac("sha512", secretKey)
      .update(req.rawBody)
      .digest("hex");

    const expectedBuffer = Buffer.from(hash, "hex");
    const receivedBuffer = Buffer.from(signature, "hex");

    if (
      expectedBuffer.length !== receivedBuffer.length ||
      !crypto.timingSafeEqual(
        expectedBuffer,
        receivedBuffer
      )
    ) {
      return res.status(400).send("Invalid signature.");
    }

    const event = req.body;

    if (event.event !== "charge.success") {
      return res.status(200).send("Event ignored.");
    }

    const data = event.data;
    const reference = data?.reference;

    if (!reference || data.status !== "success") {
      return res.status(200).send(
        "Payment was not successful or reference is missing."
      );
    }

    const session = await CheckoutSession.findOne({
      paymentReference: reference
    });

    if (!session) {
      console.error(
        "Checkout session not found:",
        reference
      );

      return res.status(200).send(
        "Checkout session not found."
      );
    }

    const validation = validatePaystackPayment(
      session,
      data
    );

    if (!validation.valid) {
      console.error(
        `Paystack webhook validation failed for ${reference}: ${validation.message}`
      );

      return res.status(200).send(
        validation.message
      );
    }

    if (session.projectId) {
      return await handleProjectPayment(
        req,
        res,
        session,
        data,
        reference
      );
    }

    if (session.preorderId) {
      return await handlePreOrderPayment(
        res,
        session,
        data,
        reference
      );
    }

    console.error(
      "Unknown checkout session type:",
      session._id
    );

    return res.status(200).send(
      "Unknown checkout session type."
    );

  } catch (error) {
    console.error(
      "Paystack webhook error:",
      error.response?.data || error.message
    );

    return res.status(500).send("Webhook error.");
  }
};


/*
|--------------------------------------------------------------------------
| Handle preorder payment from webhook
|--------------------------------------------------------------------------
*/

const handlePreOrderPayment = async (
  res,
  session,
  data,
  reference
) => {
  const validation = validatePaystackPayment(
    session,
    data
  );

  if (!validation.valid) {
    console.error(
      "Preorder payment validation failed:",
      reference,
      validation.message
    );

    return res.status(200).send(
      validation.message
    );
  }

  // Retry order finalisation if the session was already marked successful.
  if (session.paymentStatus === "success") {
    try {
      await finalizeOrderPayment(session, data);
    } catch (error) {
      console.error(
        "Preorder finalisation retry failed:",
        error.message
      );

      return res.status(500).send(
        "Payment received, but order finalisation failed."
      );
    }

    return res.status(200).send(
      "Preorder payment already processed."
    );
  }

  if (!["pending", "cancelled"].includes(session.paymentStatus)) {
    return res.status(200).send(
      "Preorder payment session is no longer pending."
    );
  }

  const updatedSession = await markSessionSuccessful(session);

  if (!updatedSession) {
    return res.status(200).send(
      "Preorder payment already processed."
    );
  }

  let result;

  try {
    result = await finalizeOrderPayment(
      updatedSession,
      data
    );
  } catch (error) {
    console.error(
      "Preorder finalisation failed:",
      error.message
    );

    // Return 500 so Paystack can retry the webhook.
    return res.status(500).send(
      "Payment received, but order finalisation failed."
    );
  }

  await cancelOtherPreOrderSessions(
    session.preorderId,
    reference
  );

  if (result.duplicate) {
    return res.status(200).send(
      "Duplicate preorder payment recorded. Refund may be required."
    );
  }

  return res.status(200).send(
    "Preorder payment processed successfully."
  );
};


/*
|--------------------------------------------------------------------------
| Handle project payment from webhook
|--------------------------------------------------------------------------
*/

const handleProjectPayment = async (
  req,
  res,
  session,
  data,
  reference
) => {
  const validation = validatePaystackPayment(
    session,
    data
  );

  if (!validation.valid) {
    console.error(
      "Project payment validation failed:",
      reference,
      validation.message
    );

    return res.status(200).send(
      validation.message
    );
  }

  // Do not create another ledger entry for an already processed payment.
  if (session.paymentStatus === "success") {
    return res.status(200).send(
      "Project payment already processed."
    );
  }

  if (!["pending", "cancelled"].includes(session.paymentStatus)) {
    return res.status(200).send(
      "Project payment session is no longer pending."
    );
  }

  const project = await Project.findById(session.projectId);

  if (!project) {
    console.error(
      "Project not found:",
      session.projectId
    );

    return res.status(200).send("Project not found.");
  }

  const updatedSession = await markSessionSuccessful(session);

  if (!updatedSession) {
    return res.status(200).send(
      "Project payment already processed."
    );
  }

  const paidAt = data.paid_at
    ? new Date(data.paid_at)
    : new Date();

  const paidProject = await markProjectPaid(
    project._id,
    reference,
    paidAt
  );

  // Record the payment because Paystack has collected the money.
  try {
    await recordProjectLedger(updatedSession, data);
  } catch (ledgerError) {
    console.error(
      "Project ledger entry failed:",
      ledgerError.message
    );

    // Return 500 so Paystack can retry the webhook.
    return res.status(500).send(
      "Payment received, but ledger recording failed."
    );
  }

  if (!paidProject) {
    console.warn(
      `Duplicate payment ${reference} for project ${project._id}: already paid, refund needed.`
    );

    return res.status(200).send(
      "Duplicate project payment recorded. Refund may be required."
    );
  }

  await cancelOtherProjectSessions(
    project._id,
    reference
  );

  const house = session.houseId
    ? await House.findById(session.houseId)
    : await House.findOne({
        ownerId: project.houseId
      });

  /*
   * Notify the House about the vendor/project amount,
   * not the customer's total checkout amount.
   */
  const amountNaira =
    Number(updatedSession.vendorAmountInKobo ?? 0) / 100;

  if (house) {
    try {
      await createNotification({
        recipientId: house.ownerId,

        type: "payment_received",

        title: `Payment received for project ${project._id}`,

        body: `Payment of ${updatedSession.currency} ${amountNaira} has been received for your project.`,

        meta: {
          amount: amountNaira,
          currency: updatedSession.currency,
          source: "project_payment",
          projectId: project._id,
          houseId: house._id,
          paymentReference: reference,

          subtotal:
            Number(updatedSession.subtotalInKobo ?? 0) / 100,

          platformFee:
            Number(updatedSession.platformFeeInKobo ?? 0) / 100,

          paystackFeeMarkup:
            Number(updatedSession.paystackFeeMarkupInKobo ?? 0) / 100
        },

        actionUrl: "/finance"
      });

    } catch (notificationError) {
      console.error(
        "Project payment notification failed:",
        notificationError.message
      );
    }
  }

  return res.status(200).send(
    "Project payment processed successfully."
  );
};
