import mongoose from 'mongoose';

const ledgerSchema = new mongoose.Schema(
  {
    houseId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "House", 
      required: true,
      index: true,
    },

    source: {
      type: String,
      enum: ["order", "project"],
      required: true,
    },

    sourceId: {
      type: mongoose.Schema.Types.ObjectId,
      required: true,
      ref: function () {
        return this.source === "order" ? "Order" : "Project";
      },
    },

    grossAmount: {
      type: Number,
      required: true,
      min: 0,
    },

    platformFee: {
      type: Number,
      required: true,
      min: 0,
    },

    
    processingFee: {
      type: Number,
      default: 0,
      min: 0,
    },

    netAmount: {
      type: Number,
      required: true,
      min: 0,
    },

    
    rate: {
      type: Number,
      default: null,
    },

    transactionReference: {
      type: String,
      required: true,
      unique: true,
      trim: true,
    },
vendorAmount: {
  type: Number,
  required: false,
  default: 0
},

subtotal: {
  type: Number,
  required: false,
  default: 0
},

paystackFeeMarkup: {
  type: Number,
  required: false,
  default: 0
},
   
    settledAt: {
      type: Date,
      required: true,
    },
  },
  {
    timestamps: true,
  }
);

ledgerSchema.index({ houseId: 1, settledAt: -1 });

ledgerSchema.index({ source: 1, sourceId: 1 });

export default mongoose.model("Ledger", ledgerSchema);