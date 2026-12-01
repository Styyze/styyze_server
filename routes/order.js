import express from 'express'
import { protect } from '../middleware/auth.js';

import {
    createPreOrder,
    getPreOrderById,
    getOrdersBySellerId, 
    getOrdersByBuyerId,
    getOrderById,
    createCheckoutDetails,
    createBuyNowPreOrder,
    updateCheckoutDetails, 
    initiateCheckout,
    getCheckoutData,
    completedOrder,
    initiateProjectPayment
} from '../controllers/order.js'



const router = express.Router();


router.get("/order/reference/:paymentReference", protect, completedOrder);
router.post('/preorder', protect, createPreOrder ); 
router.post('/buy_now', protect, createBuyNowPreOrder);
router.get("/getOrders/:seller", protect,getOrdersBySellerId);
router.get("/buyerOrder/:buyer", protect, getOrdersByBuyerId);
router.get('/order/:orderId', getOrderById);
router.get('/shipping/details/:preorderId',protect, getCheckoutData);
router.get('/preorder/:preorderId',getPreOrderById );
router.post('/order/checkout-details/:preOrderId', protect, createCheckoutDetails);
router.patch('/order/updateCheckoutDetails/:preOrderId', protect, updateCheckoutDetails );
router.post("/order/pay", protect, initiateCheckout);
router.post("/order/:projectId/pay", protect, initiateProjectPayment);



export default router