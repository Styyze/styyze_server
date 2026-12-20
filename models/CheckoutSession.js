import mongoose from 'mongoose';

const CheckoutSessionSchema = new mongoose.Schema({

  preorderId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'PreOrder',
    required: false
  },

  projectId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Project',
    required: false
  },

  houseId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'House',
    required: false
  },

  paymentProvider: {
    type: String,
    default: 'paystack'
  },

  paymentReference: {
    type: String,
    required: true,
    unique: true
  },

  paymentStatus: {
    type: String,
    enum: ['pending', 'success', 'failed', 'cancelled'],
    default: 'pending'
  },

  email: {
    type: String,
    required: true
  },

  // Final amount charged to the customer,
  // including platform fee and Paystack fee.
  amountInKobo: {
    type: Number,
    required: true
  },

  currency: {
    type: String,
    default: 'NGN'
  },

  // Original vendor/project price.
  vendorAmountInKobo: {
    type: Number,
    required: true
  },

  // Vendor price + Styyze's 7% platform fee.
  subtotalInKobo: {
    type: Number,
    required: true
  },

  // Styyze's platform fee.
  platformFeeInKobo: {
    type: Number,
    default: 0,
    required: true
  },

  // Additional amount collected to cover Paystack.
  paystackFeeMarkupInKobo: {
    type: Number,
    required: true
  },

  // Paystack pricing tier applied.
  paystackFeeTier: {
    type: Number,
    enum: [1, 2, 3],
    required: true
  },

  // Styyze platform percentage.
  feeRate: {
    type: Number,
    default: 0.07
  },

  gatewayResponse: {
    type: mongoose.Schema.Types.Mixed,
    default: null
  }

}, { timestamps: true });

CheckoutSessionSchema.pre('validate', function(next) {

  // Exactly one payment source must exist.
  if (
    (!this.preorderId && !this.projectId) ||
    (this.preorderId && this.projectId)
  ) {
    return next(
      new Error(
        'A checkout session must have either a preorderId or a projectId, but not both.'
      )
    );
  }

  next();
});

export default mongoose.model(
  'CheckoutSession',
  CheckoutSessionSchema
);