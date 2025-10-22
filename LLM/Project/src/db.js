import { MongoClient } from "mongodb"
import dotenv from "dotenv"

dotenv.config()

const MONGODB_URI = process.env.MONGODB_URI

if (!MONGODB_URI) {
    throw new Error("MongoDB URI is missing")
}

const client = new MongoClient(MONGODB_URI)

let db = null;
let clientConnected = false;

export const connect = async () => {
    if (db && clientConnected) {
        return db;
    }

    try {
        await client.connect();
        clientConnected = true;
        db = client.db("interview_assistant");

        await db.command({ ping: 1 });
        console.log("Pinged your deployment. You successfully connected to MongoDB!");
        return db;
    } catch (error) {
        console.error("Error connecting to MongoDB: ", error)
        throw error;
    }
}

export const getClient = () => {
    return client;
}

export const close = async () => {
    try {
        if (clientConnected) {
            await client.close();
            db = null;
            clientConnected = false;
            console.log("MongoDB connection closed")
        }
    } catch (error) {
        console.error("Error closing MongoDB connection: ", error)
        throw error;
    }
}

process.on("SIGINT", async () => {
    try {
        await close();
    } catch (err) {
        console.error("Error during SIGINT cleanup:", err);
    } finally {
        process.exit(0);
    }
});

process.on("SIGTERM", async () => {
    try {
        await close();
    } catch (err) {
        console.error("Error during SIGTERM cleanup:", err);
    } finally {
        process.exit(0);
    }
});