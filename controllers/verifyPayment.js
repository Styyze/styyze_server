import axios from "axios";
import CheckoutSession from "../models/CheckoutSession.js";
import CheckoutDetails from "../models/CheckoutDetails.js";
import {createNotification } from './notificationServices.js';
import { recordLedgerEntry } from "./ledgerService.js";
import { createOrdersForSession } from "./orderService.js"; 
import Project from "../models/Project.js";
import House from "../models/House.js";
import PreOrder from "../models/PreOrder.js";
import crypto from "crypto";


// Writes the ledger entry for a confirmed project payment.
// Idempotent (unique transactionReference), so it is safe to call from verify,
// from the webhook, and again on retries.
const recordProjectLedger = async (session, paystackData) => {
  const houseId = session.houseId || paystackData.metadata?.houseId;

  if (!houseId) {
    throw new Error(`No house found for payment ${session.paymentReference}`);
  }

  return recordLedgerEntry({
    houseId,
    source: "project",
    sourceId: session.projectId,
    transactionReference: session.paymentReference,
    grossAmount: session.amountInKobo / 100,
    platformFee: (session.platformFeeInKobo || 0) / 100,
    processingFee: (Number(paystackData.fees) || 0) / 100,
    rate: session.feeRate ?? null,
    paidAt: paystackData.paid_at ? new Date(paystackData.paid_at) : new Date()
  });
};


// Marks the project paid, atomically. Returns the updated project, or
// null if the project was already paid (e.g. the customer paid two payment
// links). It stores the reference that actually paid.
const markProjectPaid = (projectId, reference, paidAt) =>
  Project.findOneAndUpdate(
    { _id: projectId, paymentStatus: { $ne: "paid" } },
    {
      $set: {
        paymentStatus: "paid",
        paidAt,
        paymentReference: reference
      }
    },
    { new: true }
  );


// NEW: writes the ledger entry for a confirmed order payment.
// Same idea as recordProjectLedger: idempotent on transactionReference.
const recordOrderLedger = async (session, order, paystackData) => {
  const houseId = session.houseId || paystackData.metadata?.houseId;

  if (!houseId) {
    throw new Error(`No house found for payment ${session.paymentReference}`);
  }

  return recordLedgerEntry({
    houseId,
    source: "order",
    sourceId: order._id,
    transactionReference: session.paymentReference,
    grossAmount: session.amountInKobo / 100,
    platformFee: (session.platformFeeInKobo || 0) / 100,
    processingFee: (Number(paystackData.fees) || 0) / 100,
    rate: session.feeRate ?? null,
    paidAt: paystackData.paid_at ? new Date(paystackData.paid_at) : new Date()
  });
};


// NEW: everything that must happen once an order payment is confirmed:
// mark the preorder paid, create the order, write the ledger entry.
// Idempotent, so verify, the webhook and retries can all call it.
// Returns { orders, duplicate }. duplicate = true when this payment was made
// for a preorder that another payment had already paid.
const finalizeOrderPayment = async (session, paystackData) => {

  await PreOrder.findByIdAndUpdate(session.preorderId, { status: "paid" });

  await CheckoutDetails.findOneAndUpdate(
    { preorderId: session.preorderId },
    { status: "paid" }
  );

  const results = await createOrdersForSession(session, paystackData);

  // One payment goes to one House, so there should be exactly one order.
  // If not, we cannot attribute the fee, so do not guess: log and stop.
  if (results.length !== 1) {
    console.error(
      `Expected 1 order for payment ${session.paymentReference}, got ${results.length}. Ledger entry skipped.`
    );
    return { orders: results.map((r) => r.order), duplicate: false };
  }

  const { order, created } = results[0];

  // the order already exists from a different payment: this is a second
  // payment for the same preorder
  const duplicate =
    !created && String(order.paymentReference) !== String(session.paymentReference);

  // recorded even for a duplicate, because the money was collected
  await recordOrderLedger(session, order, paystackData);

  if (duplicate) {
    console.warn(
      `Duplicate payment ${session.paymentReference} for preorder ${session.preorderId}: already paid, refund needed.`
    );
  }

  return { orders: [order], duplicate };
};


// CHANGED: handles commerce (preorder) payments and now creates the orders
// and the ledger entry. Project references are passed to verifyProjectPayment.
export const verifyPayment = async (req, res) => {
  try {
    const { reference } = req.params;

    if (!reference) {
      return res.status(400).json({ success: false, message: "Reference is required" });
    }

    const session = await CheckoutSession.findOne({ paymentReference: reference });

    // NEW: project payments have their own verification
    if (session?.projectId) {
      return verifyProjectPayment(req, res);
    }

    // Verify with Paystack
    const response = await axios.get(
      `https://api.paystack.co/transaction/verify/${encodeURIComponent(reference)}`,
      {
        headers: {
          Authorization: `Bearer ${process.env.PAYSTACK_SECRET_KEY}`
        }
      }
    );

    const data = response.data.data;

    // Check if payment was successful
    if (data.status !== "success") {
      return res.status(400).json({ success: false, message: "Payment not successful" });
    }

    if (!session) {
      return res.status(200).json({ success: true,
         message: "Session not found",
         data:[]
         });
    }

    // NEW: the amount Paystack collected must match what we asked for
    if (
      Number(data.amount) !== Number(session.amountInKobo) ||
      data.currency !== session.currency
    ) {
      return res.status(400).json({
        success: false,
        message: "Payment amount or currency does not match"
      });
    }

    // Prevent double-processing
    if (session.paymentStatus === "success") {

      // NEW: make sure the order and ledger entry exist (heals a missed one).
      // Failures are logged, not returned: the customer's payment is fine.
      let healed = { orders: [] };
      try {
        healed = await finalizeOrderPayment(session, data);
      } catch (finalizeError) {
        console.error("Order finalisation failed:", finalizeError.message);
      }

      return res.json({
        success: true,
        message: "Payment already verified",
        type: "order",
        preorderId: session.preorderId,
        orders: healed.orders
      });
    }

    // a cancelled session can still be paid at Paystack (see the project flow)
    if (!["pending", "cancelled"].includes(session.paymentStatus)) {
      return res.status(400).json({
        success: false,
        message: "This payment session is no longer pending"
      });
    }

    // Update database (atomic: only one caller flips the session)
    const updatedSession = await CheckoutSession.findOneAndUpdate(
      {
        _id: session._id,
        paymentStatus: { $in: ["pending", "cancelled"] }
      },
      { $set: { paymentStatus: "success" } },
      { new: true }
    );

    if (!updatedSession) {
      return res.status(200).json({
        success: true,
        message: "Payment already verified",
        type: "order",
        preorderId: session.preorderId
      });
    }

    // NEW: create the order and ledger entry.
    // Failures are logged, not returned: the webhook will finish it on retry.
    let result = { orders: [], duplicate: false };
    try {
      result = await finalizeOrderPayment(updatedSession, data);
    } catch (finalizeError) {
      console.error("Order finalisation failed:", finalizeError.message);
    }

    if (result.duplicate) {
      return res.status(409).json({
        success: false,
        message:
          "This order has already been paid for. Please contact support about the duplicate payment."
      });
    }

    await CheckoutSession.updateMany(
        { 
          preorderId: session.preorderId, 
          paymentReference: { $ne: reference }, 
          paymentStatus: "pending" 
        },
        { $set: { paymentStatus: "cancelled" } }
    );

    res.json({
      success: true,
      message:
        result.orders.length > 0
          ? "Payment verified successfully"
          : "Payment verified. Your order is being finalised.",
      type: "order",
      preorderId: session.preorderId,
      orders: result.orders,
      session: updatedSession
    });

  } catch (error) {
    console.error(error?.response?.data || error.message);
    res.status(500).json({ success: false, message: error.message });
  }
};

// verify payment for project

export const verifyProjectPayment = async (req, res) => {
  try {
    const { reference } = req.params;

    if (!reference) {
      return res.status(400).json({
        success: false,
        message: "Payment reference is required"
      });
    }

    const response = await axios.get(
      `https://api.paystack.co/transaction/verify/${encodeURIComponent(reference)}`,
      {
        headers: {
          Authorization: `Bearer ${process.env.PAYSTACK_SECRET_KEY}`
        }
      }
    );

    const data = response.data.data;

    if (data.status !== "success") {
      return res.status(400).json({
        success: false,
        message: "Payment was not successful"
      });
    }

    const session = await CheckoutSession.findOne({
      paymentReference: reference
    });

    if (!session) {
      return res.status(404).json({
        success: false,
        message: "Project payment session not found"
      });
    }

    if (!session.projectId) {
      return res.status(400).json({
        success: false,
        message: "This reference is not associated with a project payment"
      });
    }

    if (session.paymentStatus === "success") {

      // make sure the ledger entry exists (heals a missed entry).
      // Failures are logged, not returned: the customer's payment is fine.
      try {
        await recordProjectLedger(session, data);
      } catch (ledgerError) {
        console.error("Ledger entry failed:", ledgerError.message);
      }

      return res.status(200).json({
        success: true,
        message: "Project payment already verified",
        data: {
          projectId: session.projectId,
          paymentStatus: session.paymentStatus
        }
      });
    }

    // a "cancelled" session can still be paid at Paystack (the customer may
    // have opened two payment links), so it must still be processed here
    if (!["pending", "cancelled"].includes(session.paymentStatus)) {
      return res.status(400).json({
        success: false,
        message: "This payment session is no longer pending"
      });
    }

    if (
      Number(data.amount) !== Number(session.amountInKobo) ||
      data.currency !== session.currency
    ) {
      return res.status(400).json({
        success: false,
        message: "Payment amount or currency does not match"
      });
    }

    const project = await Project.findById(session.projectId);

    if (!project) {
      return res.status(404).json({
        success: false,
        message: "Associated project not found"
      });
    }

    // (no project.paymentReference check: the session already belongs to this
    // project, and the project only stores the latest reference)

    if (
      project.paymentStatus === "paid" ||
      project.status === "paid"
    ) {
      return res.status(409).json({
        success: false,
        message: "Project has already been paid for"
      });
    }

    const updatedSession = await CheckoutSession.findOneAndUpdate(
      {
        _id: session._id,
        paymentStatus: { $in: ["pending", "cancelled"] }
      },
      {
        $set: {
          paymentStatus: "success"
        }
      },
      {
        new: true
      }
    );

    if (!updatedSession) {
      const latestSession = await CheckoutSession.findById(
        session._id
      );

      if (latestSession?.paymentStatus === "success") {
        return res.status(200).json({
          success: true,
          message: "Project payment already verified"
        });
      }

      return res.status(409).json({
        success: false,
        message: "Payment session could not be updated"
      });
    }

    const paidAt = data.paid_at ? new Date(data.paid_at) : new Date();

    // atomic update; returns null if another payment paid this project first
    const paidProject = await markProjectPaid(project._id, reference, paidAt);

    // create the ledger entry now that the payment is verified. It is
    // recorded even for a duplicate payment, because the money was collected.
    // Failures are logged, not returned: the webhook will fill it in on retry.
    try {
      await recordProjectLedger(updatedSession, data);
    } catch (ledgerError) {
      console.error("Ledger entry failed:", ledgerError.message);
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

    await CheckoutSession.updateMany(
      {
        projectId: project._id,
        paymentReference: {
          $ne: reference
        },
        paymentStatus: "pending"
      },
      {
        $set: {
          paymentStatus: "cancelled"
        }
      }
    );

    return res.status(200).json({
      success: true,
      message: "Project payment verified successfully",
      data: {
        projectId: project._id,
        paymentReference: reference,
        paymentStatus: updatedSession.paymentStatus,
        amount: updatedSession.amountInKobo / 100,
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
        "Failed to verify project payment"
    });
  }
};
// paystack webhook

export const paystackWebhook = async (req, res) => {
  console.log("Paystack webhook received!");

  try {
    const signature = req.headers["x-paystack-signature"];

    if (!req.rawBody || !signature) {
      return res.status(400).send("Missing webhook signature or raw body");
    }

    const hash = crypto
      .createHmac("sha512", process.env.PAYSTACK_SECRET_KEY)
      .update(req.rawBody)
      .digest("hex");

    const expectedBuffer = Buffer.from(hash, "hex");
    const receivedBuffer = Buffer.from(signature, "hex");

    if (
      expectedBuffer.length !== receivedBuffer.length ||
      !crypto.timingSafeEqual(expectedBuffer, receivedBuffer)
    ) {
      return res.status(400).send("Invalid signature");
    }

    const event = req.body;

    if (event.event !== "charge.success") {
      return res.status(200).send("Event ignored");
    }

    const data = event.data;
    const reference = data.reference;

    if (data.status !== "success") {
      return res.status(200).send("Payment was not successful");
    }

    const session = await CheckoutSession.findOne({
      paymentReference: reference
    });

    if (!session) {
      console.error("Checkout session not found:", reference);

      return res.status(200).send("Checkout session not found");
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

    console.error("Unknown checkout session type:", session._id);

    return res.status(200).send("Unknown payment type");

  } catch (error) {
    console.error(
      "Paystack webhook error:",
      error.response?.data || error.message
    );

    return res.status(500).send("Webhook error");
  }
};




// CHANGED: now creates the order and the ledger entry
const handlePreOrderPayment = async (
  res,
  session,
  data,
  reference
) => {
  if (session.paymentStatus === "success") {

    // NEW: make sure the order and ledger entry exist. If this throws, the
    // webhook returns 500 and Paystack retries, so a missed one heals itself.
    await finalizeOrderPayment(session, data);

    return res.status(200).send("Preorder payment already processed");
  }

  if (
    Number(data.amount) !== Number(session.amountInKobo) ||
    data.currency !== session.currency
  ) {
    console.error("Preorder payment amount mismatch:", reference);

    return res.status(200).send("Payment amount mismatch");
  }

  const updatedSession = await CheckoutSession.findOneAndUpdate(
    {
      _id: session._id,
      // also accept a cancelled session: the first successful payment cancels
      // the other pending sessions, but their Paystack links still work
      paymentStatus: { $in: ["pending", "cancelled"] }
    },
    {
      $set: {
        paymentStatus: "success"
      }
    },
    {
      new: true
    }
  );

  if (!updatedSession) {
    return res.status(200).send("Preorder payment already processed");
  }

  // NEW: mark preorder paid, create the order, write the ledger entry.
  // Not wrapped in try/catch on purpose: on failure the webhook returns 500
  // and Paystack retries (the early return above then finishes the job).
  const { duplicate } = await finalizeOrderPayment(updatedSession, data);

  if (duplicate) {
    return res.status(200).send("Duplicate preorder payment recorded");
  }

  await CheckoutSession.updateMany(
    {
      preorderId: session.preorderId,
      paymentReference: {
        $ne: reference
      },
      paymentStatus: "pending"
    },
    {
      $set: {
        paymentStatus: "cancelled"
      }
    }
  );

  return res.status(200).send("Preorder payment processed successfully");
};




const handleProjectPayment = async (
  req,
  res,
  session,
  data,
  reference
) => {
  if (session.paymentStatus === "success") {

    // make sure the ledger entry exists. If this throws, the webhook
    // returns 500 and Paystack retries, so a missed entry heals itself.
    await recordProjectLedger(session, data);

    return res.status(200).send("Project payment already processed");
  }

  if (
    Number(data.amount) !== Number(session.amountInKobo) ||
    data.currency !== session.currency
  ) {
    console.error("Project payment amount mismatch:", reference);

    return res.status(200).send("Payment amount mismatch");
  }

  // Find project
  const project = await Project.findById(session.projectId);

  if (!project) {
    console.error("Project not found:", session.projectId);

    return res.status(200).send("Project not found");
  }

  // (no project.paymentReference check, see verifyProjectPayment)

  const updatedSession = await CheckoutSession.findOneAndUpdate(
    {
      _id: session._id,
      // also accept a cancelled session (see handlePreOrderPayment)
      paymentStatus: { $in: ["pending", "cancelled"] }
    },
    {
      $set: {
        paymentStatus: "success"
      }
    },
    {
      new: true
    }
  );

  if (!updatedSession) {
    return res.status(200).send("Project payment already processed");
  }

  const paidAt = data.paid_at ? new Date(data.paid_at) : new Date();

  // atomic update; returns null if another payment paid this project first
  const paidProject = await markProjectPaid(project._id, reference, paidAt);

  
  await recordProjectLedger(updatedSession, data);

  // the project was already paid by another payment: flag it for a refund
  if (!paidProject) {
    console.warn(
      `Duplicate payment ${reference} for project ${project._id}: already paid, refund needed.`
    );

    return res.status(200).send("Duplicate project payment recorded");
  }

  await CheckoutSession.updateMany(
    {
      projectId: project._id,
      paymentReference: {
        $ne: reference
      },
      paymentStatus: "pending"
    },
    {
      $set: {
        paymentStatus: "cancelled"
      }
    }
  );

  const house = session.houseId
    ? await House.findById(session.houseId)
    : await House.findOne({ ownerId: project.houseId });

  const amountNaira = session.amountInKobo / 100;

  // Create notification
  if (house) {
    try {
      await createNotification({
        recipientId: house.ownerId,

        type: "payment_received",

        title: `Payment received for project ${project._id}`,

        body: `Payment of ${session.currency} ${amountNaira} has been received for your project.`,

        meta: {
          amount: amountNaira,
          currency: session.currency,
          source: "project_payment",
          projectId: project._id,
          houseId: house._id,
          paymentReference: reference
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

  return res.status(200).send("Project payment processed successfully");
};