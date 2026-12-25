import Product from '../models/Product.js';
import CheckoutSession from '../models/CheckoutSession.js';
import CheckoutDetails from '../models/CheckoutDetails.js';
import PreOrder from '../models/PreOrder.js';
import Cart from '../models/Cart.js';
import Order from '../models/Order.js'; 
import mongoose from 'mongoose';
import crypto from 'crypto';
import axios from "axios";
import asyncHandler from 'express-async-handler';
import Project from '../models/Project.js';
import House from '../models/House.js';
import Quote from '../models/Quote.js';



const getPlatformFeeRate = () =>
  Number(process.env.PAYSTACK_PLATFORM_PERCENTAGE_CHARGE || 0.07);

// Convert naira to kobo
const toKobo = (amount) =>
  Math.round(Number(amount) * 100);

// Paystack Nigeria local transaction fees
const PAYSTACK_FEE_RATE = 0.015;
const PAYSTACK_FLAT_FEE_KOBO = 10000; // ₦100
const PAYSTACK_FEE_CAP_KOBO = 200000; // ₦2,000
const PAYSTACK_FLAT_FEE_THRESHOLD_KOBO = 250000; // ₦2,500

/**
 * Calculates the customer checkout amount after accounting
 * for Paystack transaction charges.
 *
 * Tier 1: Below ₦2,500: 1.5%
 * Tier 2: 1.5% + ₦100
 * Tier 3: Maximum Paystack fee of ₦2,000
 *
 * All calculations are performed in kobo.
 */
const calculatePaystackCheckout = (subtotalInKobo) => {

  const grossUp = (flatFeeInKobo) => {
    return Math.ceil(
      (subtotalInKobo + flatFeeInKobo) /
      (1 - PAYSTACK_FEE_RATE)
    ) + 1; // Additional 1 kobo rounding buffer
  };

  // First check whether the ₦100 flat fee is waived.
  const tier1Amount = grossUp(0);

  if (tier1Amount < PAYSTACK_FLAT_FEE_THRESHOLD_KOBO) {
    return {
      checkoutAmountInKobo: tier1Amount,
      tier: 1
    };
  }

  // Calculate with 1.5% + ₦100.
  const tier2Amount = grossUp(PAYSTACK_FLAT_FEE_KOBO);

  const estimatedPaystackFee =
    (tier2Amount * PAYSTACK_FEE_RATE) +
    PAYSTACK_FLAT_FEE_KOBO;

  // If the processing fee reaches the cap, use the capped formula.
  if (estimatedPaystackFee >= PAYSTACK_FEE_CAP_KOBO) {
    return {
      checkoutAmountInKobo:
        subtotalInKobo + PAYSTACK_FEE_CAP_KOBO,
      tier: 3
    };
  }

  return {
    checkoutAmountInKobo: tier2Amount,
    tier: 2
  };
};


/**
 * Complete Styyze payment calculation.
 *
 * vendorAmount = Original vendor/project amount
 * platformFee = 7% of vendorAmount
 * subtotal = vendorAmount + platformFee
 * checkoutAmount = subtotal + Paystack processing fee
 */
const calculateStyyzePayment = (vendorAmount) => {

  const vendorAmountInKobo = toKobo(vendorAmount);

  const platformFeeInKobo = Math.round(
    vendorAmountInKobo * getPlatformFeeRate()
  );

  const subtotalInKobo =
    vendorAmountInKobo + platformFeeInKobo;

  const {
    checkoutAmountInKobo,
    tier
  } = calculatePaystackCheckout(subtotalInKobo);

  return {
    vendorAmountInKobo,
    platformFeeInKobo,
    subtotalInKobo,
    checkoutAmountInKobo,

    // This is the additional amount collected to cover Paystack.
    paystackFeeMarkupInKobo:
      checkoutAmountInKobo - subtotalInKobo,

    paystackFeeTier: tier,

    feeRate: getPlatformFeeRate()
  };
};


const mixedSellersResponse = (orderItems) => {
  const groups = new Map();

  for (const item of orderItems) {
    const key = item.sellerId.toString();

    if (!groups.has(key)) {
      groups.set(key, []);
    }

    groups.get(key).push(item.productId.toString());
  }

  if (groups.size <= 1) return null;

  return {
    success: false,
    code: "MULTIPLE_SELLERS",
    message: "Items from different sellers must be checked out separately.",
    groups: [...groups].map(([sellerId, productIds]) => ({ sellerId, productIds }))
  };
};


// Create check-out details
export const createCheckoutDetails = async (req, res) => {
  try {

    const { preOrderId } = req.params;
    const buyerId = req.user.id;

    const {
      shippingAddress,
      paymentInfo
    } = req.body;

    if (!mongoose.Types.ObjectId.isValid(preOrderId)) {
      return res.status(400).json({
        success: false,
        message: "Invalid preorderId"
      });
    }

    const preorder = await PreOrder.findById(preOrderId);

    if (!preorder) {
      return res.status(404).json({
        success: false,
        message: "PreOrder not found"
      });
    }

    // Prevent duplicate checkout details
    const existing = await CheckoutDetails.findOne({
      preorderId: preOrderId
    });

    if (existing) {
      return res.status(400).json({
        success: false,
        message: "CheckoutDetails already exists"
      });
    }

    const checkoutDetails = await CheckoutDetails.create({
      preorderId: preOrderId,
      buyerId:buyerId,
      shippingAddress,
      paymentInfo,
      status: "ready-for-payment"
    });

    res.status(201).json({
      success: true,
      data: checkoutDetails
    });

  } catch (error) {

    res.status(500).json({
      success: false,
      message: error.message
    });

  }
};
export const updateCheckoutDetails = async (req, res) => {

  try {

const { preOrderId } = req.params;
console.log("preorder from client", preOrderId);
    const {
      shippingAddress,
      paymentInfo
    } = req.body;

    // Validate ObjectId
    if (!mongoose.Types.ObjectId.isValid(preOrderId)) {
      return res.status(400).json({
        success: false,
        message: 'Invalid preorderId'
      });
    }

    // Check preorder exists
    const preorder = await PreOrder.findById(preOrderId);

    if (!preorder) {
      return res.status(404).json({
        success: false,
        message: 'PreOrder not found'
      });
    }

    //Prevent editing after payment started
    if (preorder.status === 'payment-started') {
      return res.status(400).json({
        success: false,
        message: 'Cannot update after payment has started'
      });
    }

    // Find checkout details
    const checkoutDetails = await CheckoutDetails.findOne({preorderId:
      preOrderId
    });

    if (!checkoutDetails) {
      return res.status(404).json({
        success: false,
        message: 'CheckoutDetails not found'
      });
    }

    // PATCH update (only provided fields)
    if (shippingAddress) {
      checkoutDetails.shippingAddress = {
        ...checkoutDetails.shippingAddress,
        ...shippingAddress
      };
    }

    if (paymentInfo) {
      checkoutDetails.paymentInfo = {
        ...checkoutDetails.paymentInfo,
        ...paymentInfo
      };
    }

    await checkoutDetails.save();

    res.status(200).json({
      success: true,
      data: checkoutDetails
    });

  } catch (error) {

    res.status(500).json({
      success: false,
      message: error.message
    });
    console.log(error);
  }
};

// get orders by sellerId
export const getOrdersBySellerId = async (req, res) => {
  try {
    //const { seller } = req.params;
    const seller = req.user.id;

    if (!mongoose.Types.ObjectId.isValid(seller)) {
      return res.status(400).json({
        success: false,
        message: 'Invalid sellerId'
      });
    }

    const sellerObjectId = new mongoose.Types.ObjectId(seller);

    // CHANGED: reads Order (the model the payment flow now writes to)
    const orders = await Order.aggregate([
      // Only orders containing this seller
      {
        $match: {
          'items.sellerId': sellerObjectId
        }
      },

      // Keep only this seller's items
      {
        $addFields: {
          items: {
            $filter: {
              input: '$items',
              as: 'item',
              cond: { $eq: ['$$item.sellerId', sellerObjectId] }
            }
          }
        }
      },

      //  Recalculate totalAmount for this seller
      {
        $addFields: {
          totalAmount: {
            $sum: {
              $map: {
                input: '$items',
                as: 'item',
                in: { $multiply: ['$$item.price', '$$item.quantity'] }
              }
            }
          }
        }
      },

      //  Sort newest first
      { $sort: { createdAt: -1 } }
    ]);

    return res.status(200).json({
      success: true,
      count: orders.length,
      data: orders
    });

  } catch (error) {
    console.error('Seller order fetch error:', error);
    return res.status(500).json({
      success: false,
      message: 'Failed to fetch seller orders'
    });
  }
};

// get orders by buyerId
export const getOrdersByBuyerId = async (req, res) => {
  try {
    //const { buyer } = req.params;
    const buyer=req.user.id;

    //  Validate buyerId
    if (!mongoose.Types.ObjectId.isValid(buyer)) {
      return res.status(400).json({
        success: false,
        message: 'Invalid buyerId'
      });
    }

    //  Fetch buyer's orders
    // CHANGED: reads Order (the model the payment flow now writes to)
    const orders = await Order.find({
      buyerId: buyer
    })
      .sort({ createdAt: -1 });

    return res.status(200).json({
      success: true,
      count: orders.length,
      data: orders
    });

  } catch (error) {
    console.error('Buyer order fetch error:', error);
    return res.status(500).json({
      success: false,
      message: 'Failed to fetch buyer orders'
    });
  }
};
// get preorder and user shipping details



export const getCheckoutData = asyncHandler(async (req, res) => {

  const { preorderId } = req.params;

  // Validate preorderId
  if (!mongoose.Types.ObjectId.isValid(preorderId)) {
    res.status(400);
    throw new Error("Invalid preorderId");
  }

  // Fetch preorder and checkout details
  const [preorder, checkoutDetails] = await Promise.all([

    PreOrder.findById(preorderId),

    CheckoutDetails.findOne({
      buyerId: req.user.id
    })

  ]);

  // Preorder not found
  if (!preorder) {
    res.status(404);
    throw new Error("Preorder not found");
  }

  // Calculate payment breakdown
  const currency = (preorder.currency || "NGN").toUpperCase();

  let paymentBreakdown = null;

  if (currency === "NGN") {

    const {
      vendorAmountInKobo,
      platformFeeInKobo,
      checkoutAmountInKobo,
      paystackFeeMarkupInKobo,
      paystackFeeTier,
      feeRate
    } = calculateStyyzePayment(preorder.totalAmount);

    paymentBreakdown = {
      subtotal: vendorAmountInKobo / 100,
      platformFee: platformFeeInKobo / 100,
      paystackCharges: paystackFeeMarkupInKobo / 100,
      totalAmount: checkoutAmountInKobo / 100,
      currency,
      paystackFeeTier,
      feeRate
    };

  }

  res.status(200).json({

    success: true,

    preorder,

    checkoutDetails,

    paymentBreakdown

  });

});


// getPreOrderById
export const getPreOrderById = async (req, res) => {
  try {
    const { preorderId } = req.params;

    // Validate ObjectId
    if (!mongoose.Types.ObjectId.isValid(preorderId)) {
      return res.status(400).json({
        success: false,
        message: "Invalid preorderId"
      });
    }

    // Fetch preorder
    const preorder = await PreOrder.findById(preorderId)
      .populate("buyerId", "name email");

    if (!preorder) {
      return res.status(404).json({
        success: false,
        message: "PreOrder not found"
      });
    }

    const currency = (preorder.currency || "NGN").toUpperCase();

    let paymentBreakdown = null;

    // Calculate payment breakdown for NGN transactions
    if (currency === "NGN") {
      const {
        vendorAmountInKobo,
        platformFeeInKobo,
        checkoutAmountInKobo,
        paystackFeeMarkupInKobo,
        paystackFeeTier,
        feeRate
      } = calculateStyyzePayment(preorder.totalAmount);

      paymentBreakdown = {
        subtotal: vendorAmountInKobo / 100,
        platformFee: platformFeeInKobo / 100,
        paystackCharges: paystackFeeMarkupInKobo / 100,
        totalAmount: checkoutAmountInKobo / 100,
        currency,
        paystackFeeTier,
        feeRate
      };
    }

    return res.status(200).json({
      success: true,
      data: {
        ...preorder.toObject(),
        paymentBreakdown
      }
    });

  } catch (error) {
    console.error("Get PreOrder Error:", error);

    return res.status(500).json({
      success: false,
      message: error.message
    });
  }
};

// buy now create pre-order
export const createBuyNowPreOrder = async (req, res) => {
  try {
    const { items } = req.body;

        const buyerId = req.user.id;

    // Validate items
    if (!items || !Array.isArray(items) || items.length === 0) {
      return res.status(400).json({
        success: false,
        message: "Items array is required"
      });
    }

    let orderItems = [];
    let totalAmount = 0;

    for (const item of items) {

      if (!mongoose.Types.ObjectId.isValid(item.productId)) {
        return res.status(400).json({
          success: false,
          message: "Invalid productId"
        });
      }

      if (!Number.isInteger(item.quantity) || item.quantity < 1) {
        return res.status(400).json({
          success: false,
          message: "Quantity must be at least 1"
        });
      }

      // find product
      const product = await Product.findById(item.productId);

      if (!product) {
        return res.status(404).json({
          success: false,
          message: "Product not found"
        });
      }

      if (product.stock < item.quantity) {
        return res.status(400).json({
          success: false,
          message: `Only ${product.stock} left in stock`
        });
      }

      const subtotal = product.price * item.quantity;
      totalAmount += subtotal;

      orderItems.push({
        productId: product._id,
        title: product.title,
        price: product.price,
        quantity: item.quantity,
        mediaUrl: product.media?.[0]?.mediaUrl || null,
        sellerId: product.seller
      });
    }

    // NEW: one preorder = one seller = one payment
    const mixed = mixedSellersResponse(orderItems);

    if (mixed) {
      return res.status(409).json(mixed);
    }

    const preorder = await PreOrder.create({
      buyerId,
      items: orderItems,
      totalAmount,
      currency: "NGN",
      status: "pending"
    });

    return res.status(201).json({
      success: true,
      data: preorder
    });

  } catch (error) {

    console.error("Create PreOrder Error:", error);

    return res.status(500).json({
      success: false,
      message: error.message
    });
  }
};
// Create Pre-Order
export const createPreOrder = async (req, res) => {
  try {
    const { cartId } = req.body;
    const buyerId = req.user.id;
;
    // Validate cartId
    if (!mongoose.Types.ObjectId.isValid(cartId)) {
      return res.status(400).json({
        success: false,
        message: "Invalid cartId"
      });
    }

    // Fetch cart
    const cart = await Cart.findById(cartId);

    if (!cart) {
      return res.status(404).json({
        success: false,
        message: "Cart not found"
      });
    }

    //ensure cart belongs to logged-in user
    if (!cart.buyerId.equals(buyerId)) {
  return res.status(403).json({
    success: false,
    message: "Unauthorized access to cart"
  });
}

    // Validate cart items
    if (!cart.items || cart.items.length === 0) {
      return res.status(400).json({
        success: false,
        message: "Cart is empty"
      });
    }

    // Collect product IDs
    const productIds = cart.items.map(item => item.product);

    const products = await Product.find({
      _id: { $in: productIds }
    });

    if (products.length === 0) {
      return res.status(404).json({
        success: false,
        message: "No valid products found"
      });
    }

    const productMap = new Map(
      products.map(p => [p._id.toString(), p])
    );

    let orderItems = [];
    let totalAmount = 0;

    for (const item of cart.items) {
      const product = productMap.get(item.product.toString());

      if (!product) {
        return res.status(404).json({
          success: false,
          message: `Product not found: ${item.product}`
        });
      }

      if (product.stock < item.quantity) {
        return res.status(400).json({
          success: false,
          message: `Only ${product.stock} left for ${product.title}`
        });
      }

      const subtotal = product.price * item.quantity;
      totalAmount += subtotal;

      orderItems.push({
        productId: product._id,
        title: product.title,
        price: product.price,
        quantity: item.quantity,
        mediaUrl: product.media?.[0]?.mediaUrl || null,
        sellerId: product.seller
      });
    }

    // NEW: one preorder = one seller = one payment
    const mixed = mixedSellersResponse(orderItems);

    if (mixed) {
      return res.status(409).json(mixed);
    }

    // Create PreOrder snapshot
    const preorder = await PreOrder.create({
      buyerId,
      items: orderItems,
      totalAmount,
      currency: products[0]?.currency || "NGN",
      status: "pending"
    });

    return res.status(201).json({
      success: true,
      data: preorder
    });

  } catch (error) {
    console.error("Create PreOrder Error:", error);

    return res.status(500).json({
      success: false,
      message: error.message
    });
  }
};
// Initiate payment
// CHANGED: the payment is now split to the seller's House (subaccount + platform fee),
// and the session stores the House and fee so the ledger can record them.
export const initiateCheckout = async (req, res) => {
  try {
    const { preorderId, email } = req.body;
    const buyerId = req.user.id;

    // Validate IDs
    if (
      !mongoose.Types.ObjectId.isValid(preorderId) ||
      !mongoose.Types.ObjectId.isValid(buyerId)
    ) {
      return res.status(400).json({
        success: false,
        message: "Invalid preorderId or buyerId"
      });
    }

    // Find preorder
    const preorder = await PreOrder.findOne({
      _id: preorderId,
      buyerId: buyerId
    });

    if (!preorder) {
      return res.status(404).json({
        success: false,
        message: "Preorder not found"
      });
    }

    // check if already paid
    if (preorder.status === "paid") {
      return res.status(400).json({
        success: false,
        message: "Order already paid"
      });
    }

    // Ensure checkout details exist
    const checkoutDetails = await CheckoutDetails.findOne({ preorderId });


    if (!checkoutDetails) {
      return res.status(400).json({
        success: false,
        message: "Shipping and payment info required before checkout"
      });


    }

    // NEW: the payment goes to one House
    const sellerIds = [...new Set(preorder.items.map((item) => item.sellerId.toString()))];

    if (sellerIds.length !== 1) {
      return res.status(409).json({
        success: false,
        code: "MULTIPLE_SELLERS",
        message: "Items from different sellers must be checked out separately."
      });
    }

    // products store the seller's user id, so find the House by its owner
    const house = await House.findOne({ ownerId: sellerIds[0] });

    if (!house) {
      return res.status(404).json({
        success: false,
        message: "Seller's House not found"
      });
    }

    if (!house.isVerified || house.subaccountStatus !== 'created' || !house.subaccountCode) {
      return res.status(422).json({
        success: false,
        message: "This seller is not set up to receive payments yet"
      });
    }

    // Update status only if not already started
    // (moved below the checks above, so a rejected checkout does not lock the preorder)
    if (preorder.status !== "payment-started") {
      preorder.status = "payment-started";
      await preorder.save();
    }

   const paymentReference = crypto.randomUUID();
const customerEmail = email || req.user.email;

// This fee schedule is for Nigerian local NGN transactions.
if (preorder.currency !== "NGN") {
  return res.status(400).json({
    success: false,
    message: "This Paystack fee calculation currently supports NGN payments only."
  });
}

// Calculate vendor price, platform fee and Paystack markup.
const paymentCalculation = calculateStyyzePayment(
  preorder.totalAmount
);

const {
  vendorAmountInKobo,
  platformFeeInKobo,
  subtotalInKobo,
  checkoutAmountInKobo,
  paystackFeeMarkupInKobo,
  paystackFeeTier,
  feeRate
} = paymentCalculation;

    const session = await CheckoutSession.create({
  preorderId,
  houseId: house._id,
  paymentReference,
  paymentStatus: "pending",
  currency: preorder.currency,
  email: customerEmail,

  // Actual amount customer will pay
  amountInKobo: checkoutAmountInKobo,

  // Financial breakdown
  vendorAmountInKobo,
  subtotalInKobo,
  platformFeeInKobo,
  paystackFeeMarkupInKobo,
  paystackFeeTier,

  feeRate,
  paymentProvider: "paystack"
});

    // Initialize Paystack transaction
    const paystackResponse = await axios.post(
  "https://api.paystack.co/transaction/initialize",
  {
    email: customerEmail,

    // Customer pays the complete amount.
    amount: checkoutAmountInKobo,

    currency: preorder.currency,
    reference: paymentReference,

    subaccount: house.subaccountCode,

    // Styyze receives its 7% platform fee.
    transaction_charge: platformFeeInKobo,

    // House bears the Paystack processing fee,
    // which is covered by the additional checkout markup.
    bearer: "subaccount",

    metadata: {
      type: "order",
      preorderId: preorder._id.toString(),
      houseId: house._id.toString(),
      buyerId: buyerId.toString(),

      vendorAmountInKobo,
      subtotalInKobo,
      platformFeeInKobo,
      paystackFeeMarkupInKobo,
      paystackFeeTier
    },

    callback_url: `${process.env.FRONTEND_URL || "https://styyze.vercel.app"}/marketplace/payment-success?type=order&preorderId=${preorder._id}`
  },
  {
    headers: {
      Authorization: `Bearer ${process.env.PAYSTACK_SECRET_KEY}`,
      "Content-Type": "application/json"
    }
  }
);


    const { authorization_url, access_code } = paystackResponse.data.data;

    return res.status(200).json({
  success: true,
  message: "Checkout initialized successfully",

  data: {
    reference: session.paymentReference,
    authorizationUrl: paystackResponse.data.data.authorization_url,

    paymentBreakdown: {
      subtotal: session.subtotalInKobo / 100,

      platformFee:
        session.platformFeeInKobo / 100,

      paystackCharges:
        session.paystackFeeMarkupInKobo / 100,

      totalAmount:
        session.amountInKobo / 100,

      currency: session.currency
    }
  }
});

  } catch (error) {
    console.error(error?.response?.data || error.message);

    return res.status(500).json({
      success: false,
      message: error?.response?.data?.message || error.message
    });
  }
};

// intiate payment for project

export const initiateProjectPayment = async (req, res) => {
  try {
    const { projectId } = req.params;
    const { email } = req.body;
    const buyerId = req.user.id;

    // Validate IDs
    if (
      !mongoose.Types.ObjectId.isValid(projectId) ||
      !mongoose.Types.ObjectId.isValid(buyerId)
    ) {
      return res.status(400).json({
        success: false,
        message: "Invalid projectId or buyerId"
      });
    }

    // Find project and verify customer ownership
    const project = await Project.findOne({
      _id: projectId,
      customerId: buyerId
    });

    if (!project) {
      return res.status(200).json({
        success: false,
        message: "Project not found or unauthorized",
        data:[]
      });
    }

    // Check if already paid
    if (project.paymentStatus === "paid" || project.status === "paid") {
      return res.status(409).json({
        success: false,
        message: "Project has already been paid for"
      });
    }

    let amount = 0;
    let currency = 'NGN';

    if (project.pricing && project.pricing.amount) {
      amount = project.pricing.amount;
      currency = project.pricing.currency || 'NGN';
    } else {
      const quote = await Quote.findOne({ projectId: project._id, status: 'accepted' });
      if (!quote) {
        return res.status(400).json({
          success: false,
          message: "Project does not have an accepted price or quote yet"
        });
      }
      amount = quote.amount;
      currency = quote.currency || 'NGN';
    }

    if (!amount || amount <= 0) {
      return res.status(400).json({
        success: false,
        message: "Invalid project amount"
      });
    }

    // CHANGED: Project.houseId is the owner's user id, so find the House by its owner
    // (House.findById(project.houseId) never matched)
    const house = await House.findOne({ ownerId: project.houseId });
    if (!house) {
      return res.status(404).json({
        success: false,
        message: "Associated House not found"
      });
    }

    if (!house.isVerified || house.subaccountStatus !== 'created' || !house.subaccountCode) {
      return res.status(422).json({
        success: false,
        message: "House is not fully verified or payment subaccount is missing"
      });
    }

    const paymentReference = crypto.randomUUID();

if (currency !== "NGN") {
  return res.status(400).json({
    success: false,
    message: "This Paystack fee calculation currently supports NGN payments only."
  });
}

const paymentCalculation = calculateStyyzePayment(amount);

const {
  vendorAmountInKobo,
  platformFeeInKobo,
  subtotalInKobo,
  checkoutAmountInKobo,
  paystackFeeMarkupInKobo,
  paystackFeeTier,
  feeRate
} = paymentCalculation;
    // Create checkout session for verification mapping
    // CHANGED: stores the House and fee for the ledger (totalAmount is not a field
    // on CheckoutSession, so it is no longer passed)
   const session = await CheckoutSession.create({
  projectId,
  houseId: house._id,
  paymentReference,
  paymentStatus: "pending",
  currency,
  email: email || req.user.email,

  // Customer's final checkout amount
  amountInKobo: checkoutAmountInKobo,

  // Payment breakdown
  vendorAmountInKobo,
  subtotalInKobo,
  platformFeeInKobo,
  paystackFeeMarkupInKobo,
  paystackFeeTier,

  feeRate,
  paymentProvider: "paystack"
});

    project.paymentReference = paymentReference;
    await project.save();

    const paystackResponse = await axios.post(
  "https://api.paystack.co/transaction/initialize",
  {
    email: email || req.user.email,

    // Final amount including 7% platform fee and Paystack fee.
    amount: checkoutAmountInKobo,

    currency,
    reference: paymentReference,

    subaccount: house.subaccountCode,

    // Styyze's 7% platform fee.
    transaction_charge: platformFeeInKobo,

    // The House bears Paystack's processing fee.
    bearer: "subaccount",

    metadata: {
      type: "project",
      projectId: project._id.toString(),
      houseId: house._id.toString(),
      customerId: buyerId.toString(),

      vendorAmountInKobo,
      subtotalInKobo,
      platformFeeInKobo,
      paystackFeeMarkupInKobo,
      paystackFeeTier
    },

    callback_url: `${process.env.FRONTEND_URL || "https://styyze.vercel.app"}/marketplace/payment-success?type=project&projectId=${project._id}`
  },
  {
    headers: {
      Authorization: `Bearer ${process.env.PAYSTACK_SECRET_KEY}`,
      "Content-Type": "application/json"
    }
  }
);


    const { authorization_url, access_code } = paystackResponse.data.data;

    return res.status(200).json({
  success: true,
  message: "Checkout initialized successfully",

  data: {
    reference: session.paymentReference,
    authorizationUrl: paystackResponse.data.data.authorization_url,

    paymentBreakdown: {
      subtotal: session.subtotalInKobo / 100,

      platformFee:
        session.platformFeeInKobo / 100,

      paystackCharges:
        session.paystackFeeMarkupInKobo / 100,

      totalAmount:
        session.amountInKobo / 100,

      currency: session.currency
    }
  }
});


  } catch (error) {
    console.error("Project payment initialization error:", error?.response?.data || error.message);
    return res.status(500).json({
      success: false,
      message: error?.response?.data?.message || error.message
    });
  }
};

// completed Order
// CHANGED: this no longer creates orders. Orders are created automatically when
// the payment is confirmed (verifyPayment / the Paystack webhook), together with
// the ledger entry, so they exist even if the customer closes the tab.
// This is now a read-only lookup for the payment-success page:
// GET /order/reference/:paymentReference
export const completedOrder = async (req, res) => {
  try {

    const { paymentReference } = req.params;

    if (!paymentReference) {
      return res.status(400).json({
        success: false,
        message: "Payment reference is required"
      });
    }

    const session = await CheckoutSession.findOne({ paymentReference });

    if (!session || !session.preorderId) {
      return res.status(404).json({
        success: false,
        message: "Payment session not found"
      });
    }

    // only the buyer can look up their orders
    const preorder = await PreOrder.findById(session.preorderId).select("buyerId");

    if (!preorder) {
      return res.status(404).json({
        success: false,
        message: "PreOrder not found"
      });
    }

    if (String(preorder.buyerId) !== String(req.user.id)) {
      return res.status(403).json({
        success: false,
        message: "You are not allowed to view these orders"
      });
    }

    if (session.paymentStatus !== "success") {
      return res.status(409).json({
        success: false,
        message: "Payment has not been confirmed yet"
      });
    }

    const orders = await Order.find({ preorderId: session.preorderId })
      .sort({ createdAt: 1 });

    // paid, but the order is not created yet: verify/webhook is still working
    // on it (or will retry), so ask the client to check again shortly
    if (orders.length === 0) {
      return res.status(202).json({
        success: true,
        message: "Payment confirmed. Your order is being finalised.",
        orders: []
      });
    }

    return res.status(200).json({
      success: true,
      orders
    });

  } catch (err) {

    return res.status(500).json({
      success: false,
      message: err.message
    });

  }
};
// Update order details
// PATCH update order before checkout

export const updateOrderDetails = async (req, res) => {
  try {
    const { orderId } = req.params;

    const {
      shippingAddress,
      paymentProvider,
      paymentType,
      items
    } = req.body;

    // Validate orderId
    if (!mongoose.Types.ObjectId.isValid(orderId)) {
      return res.status(400).json({
        success: false,
        message: "Invalid orderId"
      });
    }

    // Fetch order
    const order = await Order.findById(orderId);

    if (!order) {
      return res.status(200).json({
        success: true,
        message: "Order not found",
        data:[]
      });
    }

    //  Prevent updates after payment started
    if (order.paymentStatus !== "pending") {
      return res.status(400).json({
        success: false,
        message: "Order can no longer be modified"
      });
    }

    // Update allowed simple fields
    if (shippingAddress) {
      order.shippingAddress = shippingAddress;
    }

    if (paymentProvider) {
      order.paymentProvider = paymentProvider;
    }

    if (paymentType) {
      order.paymentType = paymentType;
    }

    //  Update items (quantity only)
    if (Array.isArray(items) && items.length > 0) {

      const productIds = items.map(i => i.productId);

      const products = await Product.find({
        _id: { $in: productIds }
      });

      const productMap = new Map(
        products.map(p => [p._id.toString(), p])
      );

      let updatedItems = [];
      let recalculatedTotal = 0;

      for (const item of items) {

        const product = productMap.get(item.productId);

        if (!product) {
          return res.status(404).json({
            success: false,
            message: `Product not found: ${item.productId}`
          });
        }

        const quantity =
          Number.isInteger(item.quantity) && item.quantity > 0
            ? item.quantity
            : 1;

        if (product.stock < quantity) {
          return res.status(400).json({
            success: false,
            message: `Insufficient stock for ${product.title}`
          });
        }

        updatedItems.push({
          productId: product._id,
          title: product.title,
          price: product.price, 
          quantity,
          mediaUrl: product.media?.[0]?.mediaUrl,
          sellerId: product.seller
        });

        recalculatedTotal += product.price * quantity;
      }

      // overwrite items safely
      order.items = updatedItems;
      order.totalAmount = recalculatedTotal;
    }

    // Save updated order
    await order.save();

    return res.status(200).json({
      success: true,
      message: "Order updated successfully",
      data: order
    });

  } catch (error) {
    console.error("Update order error:", error);

    return res.status(500).json({
      success: false,
      message: "Failed to update order"
    });
  }
};

// getOrderById
export const getOrderById = async (req, res) => {
  try {
    const { orderId } = req.params;

    if (!mongoose.Types.ObjectId.isValid(orderId)) {
      return res.status(400).json({
        success: false,
        message: 'Invalid orderId'
      });
    }

    // Fetch existing order
    const order = await Order.findById(orderId);

    if (!order) {
      return res.status(200).json({
        success: false,
        message: 'Order not found',
        data:[]
      });
    }

    // Prevent checkout of already paid orders
    if (order.paymentStatus === 'paid') {
      return res.status(400).json({
        success: false,
        message: 'Order already paid'
      });
    }

    let recalculatedItems = [];
    let recalculatedTotal = 0;

    for (const item of order.items) {
      const product = await Product.findById(item.productId);

      if (!product) {
        return res.status(200).json({
          success: true,
          message: `Product not found: ${item.productId}`
        });
      }

      recalculatedItems.push({
        productId: product._id,
        title: product.title,
        price: product.price, 
        quantity: item.quantity,
        mediaUrl: product.media?.[0]?.mediaUrl,
        sellerId: product.seller
      });

      recalculatedTotal += product.price * item.quantity;
    }

    //  Update order with fresh values
    order.items = recalculatedItems;
    order.totalAmount = recalculatedTotal;

    await order.save();

    // Send final checkout summary
    return res.status(200).json({
      success: true,
      message: 'Checkout ready',
      data: {
        orderId: order._id,
        buyerId: order.buyerId,
        items: order.items,
        totalAmount: order.totalAmount,
        currency: order.currency,
        paymentStatus: order.paymentStatus
      }
    });

  } catch (error) {
    console.error('Checkout error:', error);
    return res.status(500).json({
      success: false,
      message: 'Checkout failed'
    });
  }
};