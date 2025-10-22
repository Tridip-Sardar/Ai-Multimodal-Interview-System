import { connect } from "./db.js";

export async function logTurn(session_id, turn) {
    const db = await connect();
    const sessions = db.collection("sessions");
    await sessions.updateOne(
        { session_id },
        { $push: { history: turn }, $set: { last_updated: new Date() } },
        { upsert: true }
    );
}

export async function getNextQuestion(topic, difficulty) {
    const db = await connect();
    const col = db.collection("questions");

    const q = await col.aggregate([
        { $match: { topic, difficulty } },
        { $sample: { size: 1 } },
        { $limit: 1 }
    ]).toArray();
    return q[0] || null;
}