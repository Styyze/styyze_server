import Order from "../models/Order.js";
import PreOrder from "../models/PreOrder.js";
import CheckoutDetails from "../models/CheckoutDetails.js";
import { createNotification } from "./notificationServices.js";

const PAYMENT_TYPE_BY_CHANNEL = {
  card: "card",
  bank_transfer: "bank_transfer",
  bank: "bank_transfer",
  mobile_money: "momo"
};

const PAYMENT_TYPE_BY_METHOD = {
  card: "card",
  momo: "momo",
  "bank-transfer": "bank_transfer"
};

const resolvePaymentType = (paystackData, details) =>
  PAYMENT_TYPE_BY_CHANNEL[paystackData?.channel] ||
  PAYMENT_TYPE_BY_METHOD[details?.paymentInfo?.paymentMethod] ||
  undefined;


/**
 * Creates the order(s) for a paid checkout session: one Order per seller.
 * (Checkout only allows one seller per payment today, so this is one order.)
 *
 * Idempotent: Order has a unique index on (preorderId, sellerId), so calling
 * this again (verify and webhook both fire, or on a retry) returns the
 * existing order instead of creating a duplicate. This is also why a second
 * payment for the same preorder can never create a second order.
 *
 * Returns [{ order, created }]. Notifications only go out for newly created orders.
 */
export const createOrdersForSession = async (session, paystackData = {}) => {

  const preorder = await PreOrder.findById(session.preorderId).lean();

  if (!preorder) {
    throw new Error(`PreOrder ${session.preorderId} not found`);
  }

  const details = await CheckoutDetails.findOne({
    preorderId: preorder._id
  }).lean();

  if (!details) {
    throw new Error(`Checkout details for preorder ${preorder._id} not found`);
  }

  // CheckoutDetails and Order name some address fields differently,
  // so copy them explicitly instead of passing the object straight through.
  const sa = details.shippingAddress || {};

  const shippingAddress = {
    fullName: sa.fullName,
    phone: sa.phone,
    addressLine1: sa.addressLine1,
    addressLine2: sa.addressLine2,
    city: sa.city,
    state: sa.state,
    postalCode: sa.postalCode,
    country: sa.country
  };

  const paidAt = paystackData.paid_at ? new Date(paystackData.paid_at) : new Date();
  const paymentType = resolvePaymentType(paystackData, details);

  // group the items by seller
  const itemsBySeller = new Map();

  for (const item of preorder.items) {
    const key = item.sellerId.toString();

    if (!itemsBySeller.has(key)) {
      itemsBySeller.set(key, []);
    }

    itemsBySeller.get(key).push(item);
  }

  const results = [];

  for (const [sellerId, items] of itemsBySeller) {

    const existing = await Order.findOne({
      preorderId: preorder._id,
      sellerId
    });

    if (existing) {
      results.push({ order: existing, created: false });
      continue;
    }

    const totalAmount = items.reduce(
      (sum, item) => sum + item.price * item.quantity,
      0
    );

    let order;
    let created = true;

    try {

      order = await Order.create({
        preorderId: preorder._id,
        buyerId: preorder.buyerId,
        sellerId,

        items,

        shippingAddress,

        totalAmount,
        currency: preorder.currency,

        // we know it was paid through Paystack (CheckoutDetails also allows "internal")
        paymentProvider: session.paymentProvider || "paystack",
        paymentType,
        paymentReference: session.paymentReference,

        paymentStatus: "paid",
        paidAt,

        orderStatus: "processing"
      });

    } catch (error) {

      if (error?.code === 11000) {
        order = await Order.findOne({ preorderId: preorder._id, sellerId });
        created = false;
      } else {
        throw error;
      }
    }

    results.push({ order, created });
  }

  
  for (const { order, created } of results) {

    if (!created) continue;

    try {

      const itemCount = order.items.reduce((sum, i) => sum + i.quantity, 0);
      const firstTitle = order.items[0]?.title || "your product";
      const more = order.items.length > 1 ? ` and ${order.items.length - 1} more` : "";

      await createNotification({
        recipientId: order.sellerId,

        type: "order_placed",

        title: `New order for ${firstTitle}${more}`,

        body: `You received a new order of ${itemCount} item${itemCount === 1 ? "" : "s"}.`,

        meta: {
          orderId: order._id,
          amount: order.totalAmount,
          currency: order.currency,
          itemCount
        },

        actionUrl: "/orders"
      });

      await createNotification({
        recipientId: order.buyerId,

        type: "order_update",

        title: "Payment received for your order",

        body: "Your payment was successful. The seller will start processing your order.",

        meta: {
          orderId: order._id,
          status: order.orderStatus
        },

        actionUrl: `/profile/${order.buyerId}/orders`
      });

    } catch (notificationError) {
      console.error("Order notifications failed:", notificationError);
    }
  }

  return results;
};