import Ledger from "../models/Ledger.js";

const round2 = (n) => Math.round(((n || 0) + Number.EPSILON) * 100) / 100;



export const expectedSettlementDate = (paidAt = new Date()) => {
    const d = new Date(paidAt);

    d.setUTCDate(d.getUTCDate() + 1);

    const day = d.getUTCDay(); 

    if (day === 6) d.setUTCDate(d.getUTCDate() + 2);
    else if (day === 0) d.setUTCDate(d.getUTCDate() + 1);

    return d;
};



export const recordLedgerEntry = async ({
    houseId,
    source,
    sourceId,
    transactionReference,
    grossAmount,
    platformFee = 0,
    processingFee = 0,
    rate = null,
    paidAt = new Date()
}) => {

    const gross = round2(grossAmount);
    const fee = round2(platformFee);
    const processing = round2(processingFee);
    const net = Math.max(0, round2(gross - fee - processing));

    try {

        return await Ledger.findOneAndUpdate(
            { transactionReference },
            {
                $setOnInsert: {
                    houseId,
                    source,
                    sourceId,
                    grossAmount: gross,
                    platformFee: fee,
                    processingFee: processing,
                    netAmount: net,
                    rate,
                    settledAt: expectedSettlementDate(paidAt)
                }
            },
            {
                upsert: true,
                new: true,
                runValidators: true,
                setDefaultsOnInsert: true
            }
        );

    } catch (error) {

        
        if (error?.code === 11000) {
            return Ledger.findOne({ transactionReference });
        }

        throw error;
    }
};