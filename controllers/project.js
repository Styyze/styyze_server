import Project from "../models/Project.js";
import PriceList from "../models/PriceList.js";
import Product from "../models/Product.js";
import Quote from "../models/Quote.js";
import User from '../models/Users.js';
import House from "../models/House.js";

import {createNotification } from './notificationServices.js';

const buildMeasurementSnapshot = async (measurementProfileId, customerId) => {

    const tape = await TapeMeasurement.findOne({
        _id: measurementProfileId,
        userId: customerId
    }).lean();

    if (tape) {
        return {
            values: {
                top: tape.topMeasurements,
                sleeveLengths: tape.sleeveLengths,
                trouser: tape.trouserMeasurements,
                cap: tape.capMeasurements
            },
            unit: tape.unit,
            source: "tape",
            sleeveMeasurementOrigin: tape.sleeveMeasurementOrigin,
            capturedAt: new Date()
        };
    }

    const aiScan = await CustomOrder.findOne({
        _id: measurementProfileId,
        userId: customerId
    }).lean();

    if (aiScan?.ai_measurement_data?.measurements) {
        return {
            values: aiScan.ai_measurement_data.measurements,
            unit: aiScan.ai_measurement_data.unit || "cm",
            source: "ai",
            capturedAt: new Date()
        };
    }

    return null;
};


export const createProject = async (req, res, next) => {
    try {

        const {
            type,
            houseId,

            sourcePostId,
            sourceProductId,
            sourceCollectionId,

            garmentType,
            wantsEmbellishment,
            references,

            measurementProfileId,

            fabricSource,

            eventDate,
            eventRole,

            notes

        } = req.body;


        const customerId = req.user.id;


        let measurements;

        if (measurementProfileId) {

            if (!mongoose.isValidObjectId(measurementProfileId)) {
                return res.status(400).json({
                    success: false,
                    message: "Invalid measurementProfileId"
                });
            }

            measurements = await buildMeasurementSnapshot(
                measurementProfileId,
                customerId
            );

            if (!measurements) {
                return res.status(404).json({
                    success: false,
                    message: "Measurement profile not found"
                });
            }
        }


        let pricing;


        if (sourceProductId) {

            const product = await Product.findById(sourceProductId);

            if (!product) {
                return res.status(404).json({
                    success: false,
                    message: "Tagged product not found"
                });
            }

            pricing = {
                source: "product",
                amount: product.price,
                currency: product.currency || "NGN",
                productId: product._id
            };

        } else {

            const priceEntry = await PriceList.findOne({
                houseId,
                garmentType: garmentType?.toLowerCase()
            });

            if (priceEntry) {

                let finalAmount = priceEntry.basePrice;

                if (
                    wantsEmbellishment &&
                    priceEntry.premiumPrice
                ) {
                    finalAmount += priceEntry.premiumPrice;
                }

                pricing = {
                    source: "pricelist",
                    amount: finalAmount,
                    currency: priceEntry.currency,
                    priceListId: priceEntry._id
                };

            } else {

                pricing = {
                    source: "quote",
                    amount: null,
                    currency: "NGN"
                };

            }

        }


       
        const isInstantPrice = pricing.source !== "quote";
        const now = new Date();

        if (isInstantPrice) {
            pricing.finalized = true;
            pricing.finalizedAt = now;
        }

        const project = await Project.create({

            type,

            status: isInstantPrice ? "accepted" : "submitted",

            customerId,

            houseId,

            sourcePostId,
            sourceProductId,
            sourceCollectionId,

            garmentType: garmentType?.toLowerCase(),

            wantsEmbellishment,

            references,

            measurementProfileId,

            // NEW
            measurements,

            fabricSource,

            eventDate,
            eventRole,

            notes,

            pricing,

            acceptedAt: isInstantPrice ? now : null

        });


        
        if (pricing.source === "quote") {

            await Quote.create({

                projectId: project._id,

                houseId,

                userId: customerId,

                amount: null,

                status: "awaiting_house"

            });

        }


// send notification
const customer = await User.findById(customerId).select("username name");

    await createNotification({
    recipientId: houseId,

    type: "project_received",

    title: `New ${project.garmentType} project from @${customer.username}`,

    body: `You received a new project from @${customer.username}`,

    meta: {
        projectId: project._id,
        customerId: customer._id,
        customerName: customer.username,
        garmentType: project.garmentType
    },

    actionUrl: "/projects"
});


        return res.status(201).json({

            success: true,

            message:
                pricing.source === "quote"
                    ? "Project submitted. Waiting for House pricing."
                    : "Project submitted with fixed pricing. Proceed to payment.",

            // NEW: tells the frontend to send the customer to payment
            requiresPayment: isInstantPrice,

            project

        });

    } catch (error) {

        next(error);

    }
};



//Get Customer Projects//
export const getCustomerProjects = async( req, res,next)=>{

    try{

const {customerId}=req.query;
if(customerId==="me"){
    query.customerId=req.user.id;
}
        const projects = await Project.find({
                customerId
            })

            .populate(
                "houseId",
                "name username avatar"
            )

            .sort({
                createdAt:-1
            });

        res.json({
            success:true,
            projects
        });


    }

    catch(error){

        next(error);

    }

};






//Get House projects
export const getHouseProjects = async (
    req,
    res,
    next
)=>{
const houseId= req.user.id;
console.log('houseId:', houseId);
    try{


        const projects =
            await Project.find({
                houseId:houseId
            })

            .populate(
                "customerId",
                "name username avatar"
            )

            .sort({
                createdAt:-1
            });



        res.json({
            success:true,
            data:projects
        });


    }

    catch(error){

        next(error);
        console.log("error", error)

    }

};



const allowedTransitions = {
    submitted: [
        "under_review"
    ],

    under_review: [
        "priced",
        "declined"
    ],

    priced: [
        "accepted",
        "declined"
    ],

    accepted: [
        "in_production"
    ],

    in_production: [
        "ready"
    ],

    ready: [
        "delivered"
    ],

    delivered: []
};
export const updateProjectStatus = async (req, res, next) => {
  try {
    const { status: newStatus } = req.body;
const houseId= req.user.id;
    const project = await Project.findOne({
      _id: req.params.projectId,
      houseId: houseId,
    });

    if (!project) {
      return res.status(200).json({
        message: "Project not found",
        data: [],
      });
    }

    const allowed = allowedTransitions[project.status] || [];

    if (!allowed.includes(newStatus)) {
      return res.status(400).json({
        message: `Cannot move project from ${project.status} to ${newStatus}`,
      });
    }

    project.status = newStatus;
    await project.save();

    const house = await House.findById(project.houseId);

    await createNotification({
      recipientId: houseId,
      type: "project_update",
      title: `Your ${project.garmentType} project is now ${newStatus}`,
      body: `Your project status has changed to ${newStatus}`,
      meta: {
        projectId: project._id,
        houseId: house?._id,
        houseName: house?.name,
        garmentType: project.garmentType,
        status: newStatus,
      },
      actionUrl: `/profile/${project.userId}/orders`,
    });

    return res.json({
      success: true,
      project,
    });
  } catch (error) {
    next(error);
    console.log("status error", error);
  }
};

export const respondToQuote = async ( req, res,next)=>{
    try{


const { amount,note } = req.body;


const project =await Project.findOne({_id:req.params.id,houseId:req.userId});



        if(!project){

            return res.status(404)
            .json({
                message:"Project not found"
            });

        }



        if(project.pricing.source !== "quote"){

            return res.status(400)
            .json({
                message:
                "This project does not require a quote"
            });

        }




        project.quote = {

            amount,

            note,

            status:"quoted",

            respondedAt:
                new Date()

        };



        project.pricing.amount = amount;



        project.status="priced";



        await project.save();



        res.json({

            success:true,

            project

        });



    }

    catch(error){

        next(error);

    }

};

// getProjectById
export const getProjectById = async (req, res, next) => {
    try {
        const userId = req.user?.id || req.userId;
        const projectId = req.params.projectId;

        const project = await Project.findById(projectId)
            .populate("customerId", "name username avatar")
            .populate("houseId", "name username avatar");

        if (!project) {
            return res.status(200).json({
                success: true,
                message: "Project not found",
                data:[]
            });
        }

        

        res.json({
            success: true,
            project
        });

    } catch (error) {
        next(error);
    }
};