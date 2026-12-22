import mongoose from "mongoose";
import House from "../models/House.js";
import Ledger from "../models/Ledger.js";

const CURRENCY = "NGN";

const round2 = (n) => Math.round(((n || 0) + Number.EPSILON) * 100) / 100;


const startOfMonthWAT = (now = new Date()) => {
    const WAT_OFFSET_MS = 60 * 60 * 1000;
    const wat = new Date(now.getTime() + WAT_OFFSET_MS);

    return new Date(
        Date.UTC(wat.getUTCFullYear(), wat.getUTCMonth(), 1) - WAT_OFFSET_MS
    );
};



export const getLedgerSummary = async (req, res, next) => {
    try {

        const { houseId } = req.params;

        if (!mongoose.isValidObjectId(houseId)) {
            return res.status(400).json({
                success: false,
                message: "Invalid house id"
            });
        }

        const house = await House.findById(houseId).select("ownerId");

        if (!house) {
            return res.status(200).json({
                success: true,
                message: "House not found",
                data:[]
            });
        }

        if (String(house.ownerId) !== String(req.user.id)) {
            return res.status(403).json({
                success: false,
                message: "Only the house owner can view finance information"
            });
        }

        const now = new Date();
        const monthStart = startOfMonthWAT(now);

        const [totals] = await Ledger.aggregate([
            {
                $match: {
                    houseId: new mongoose.Types.ObjectId(houseId)
                }
            },
            {
                $group: {
                    _id: null,

                    totalEarned: { $sum: "$netAmount" },

                    thisMonth: {
                        $sum: {
                            $cond: [
                                { $gte: ["$createdAt", monthStart] },
                                "$netAmount",
                                0
                            ]
                        }
                    },

                    pending: {
                        $sum: {
                            $cond: [
                                { $gt: ["$settledAt", now] },
                                "$netAmount",
                                0
                            ]
                        }
                    }
                }
            }
        ]);

        return res.status(200).json({
            success: true,
            data: {
                totalEarned: round2(totals?.totalEarned),
                thisMonth: round2(totals?.thisMonth),
                pending: round2(totals?.pending),
                currency: CURRENCY
            }
        });

    } catch (error) {
        next(error);
    }
};