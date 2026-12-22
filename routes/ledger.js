
import express from "express";

import {getLedgerSummary } from "../controllers/ledgerSummary.js";

import {protect} from "../middleware/auth.js";

const router = express.Router();



router.get( "/house/:houseId/ledger/summary", protect, getLedgerSummary);

export default router;