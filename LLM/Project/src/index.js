import express from "express";
import dotenv from "dotenv";
dotenv.config();
import { evaluateCandidate } from "./evaluator.js";
import { logTurn, getNextQuestion } from "./session.js";
import { connect } from "./db.js";
import { randomUUID } from "crypto";

const app = express();
app.use(express.json());

app.use((req, res, next) => {
    console.log(`${req.method} ${req.path}`, req.body ? 'with body' : 'no body');
    if (req.body) console.log("Body:", JSON.stringify(req.body, null, 2));
    next();
});

app.post("/start", async (req, res) => {
    try {
        console.log("Start endpoint called");

        const body = req.body || {};
        const { 
            user_id = "anonymous", 
            topic = "aptitude", 
            difficulty = "easy" 
        } = body;
        
        console.log("Using parameters:", { user_id, topic, difficulty });
        
        const db = await connect();
        const sessions = db.collection("sessions");
        const questions = db.collection("aptitude_questions");

        const totalQuestions = await questions.countDocuments();
        console.log("Total questions in database:", totalQuestions);
        
        if (totalQuestions === 0) {
            return res.status(500).json({ 
                error: "Database is empty. Please run batch upload first.",
                hint: "Run: node src/batchUpload.js"
            });
        }

        const session_id = "s_" + randomUUID();
        const sessionDoc = {
            session_id,
            user_id,
            created_at: new Date(),
            history: [],
            followups_used: 0,
            current_topic: topic,
            current_q_id: null
        };
        await sessions.insertOne(sessionDoc);
        console.log("Session created:", session_id);

        let query = { topic, difficulty };
        let matchCount = await questions.countDocuments(query);
        console.log(`Questions matching topic='${topic}' difficulty='${difficulty}':`, matchCount);

        if (matchCount === 0) {
            console.log("No exact match, trying just topic...");
            query = { topic };
            matchCount = await questions.countDocuments(query);
            console.log(`Questions matching topic='${topic}':`, matchCount);
            
            if (matchCount === 0) {
                console.log("No topic match, getting any question...");
                query = {};
            }
        }

        const firstQ = await questions.aggregate([
            { $match: query },
            { $sample: { size: 1 } }
        ]).toArray();

        if (!firstQ || firstQ.length === 0) {
            const availableTopics = await questions.distinct("topic");
            const availableDifficulties = await questions.distinct("difficulty");
            return res.status(500).json({ 
                error: "No question available",
                debug: {
                    requested: { topic, difficulty },
                    available_topics: availableTopics,
                    available_difficulties: availableDifficulties,
                    total_questions: totalQuestions
                }
            });
        }

        const selectedQuestion = firstQ[0];
        console.log("Selected question:", {
            id: selectedQuestion._id,
            topic: selectedQuestion.topic,
            difficulty: selectedQuestion.difficulty,
            preview: selectedQuestion.question?.slice(0, 50) + "..."
        });

        await sessions.updateOne(
            { session_id },
            { $set: { current_q_id: selectedQuestion._id, current_topic: topic } }
        );

        const { embedding, answer_key, steps, ...safeQ } = selectedQuestion;
        
        res.json({ 
            session_id, 
            question: safeQ,
            debug: {
                matched_with: query,
                total_available: totalQuestions
            }
        });

    } catch (error) {
        console.error("Error in /start:", error);
        res.status(500).json({ 
            error: error.message,
            stack: process.env.NODE_ENV === 'development' ? error.stack : undefined
        });
    }
});

app.post("/answer", async (req, res) => {
    try {
        console.log("Answer endpoint called");
        
        const body = req.body || {};
        const { 
            session_id, 
            candidate_answer, 
            topic = "aptitude", 
            difficulty = "easy" 
        } = body;

        console.log("Processing:", { session_id, topic, difficulty, answer_length: candidate_answer?.length });

        if (!session_id || !candidate_answer) {
            return res.status(400).json({ 
                error: "Missing required parameters",
                required: ["session_id", "candidate_answer"],
                received: Object.keys(body)
            });
        }

        console.log("Calling evaluateCandidate...");
        const evalResult = await evaluateCandidate(candidate_answer, { topic, difficulty });
        
        console.log("Evaluation complete:", {
            score: evalResult.score,
            action: evalResult.action
        });

        const turn = {
            ts: new Date(),
            candidate_answer,
            score: evalResult.score,
            gap: evalResult.gap,
            action: evalResult.action,
            question_generated: evalResult.question,
            retrieved_docs: evalResult.retrieved?.map(d => ({ 
                _id: d._id, 
                question: d.question 
            })) || []
        };
        await logTurn(session_id, turn);
        console.log("Turn logged");

        if (evalResult.action === "follow_up") {
            console.log("Sending follow-up");
            return res.json({ 
                action: "follow_up", 
                follow_up: evalResult.question,
                score: evalResult.score,
                gap: evalResult.gap
            });
        } else {
            console.log("Moving to next question");
            
            const nextDbQuestion = await getNextQuestion(topic, difficulty);
            
            if (nextDbQuestion) {
                console.log("Using database question:", {
                    id: nextDbQuestion._id,
                    topic: nextDbQuestion.topic,
                    difficulty: nextDbQuestion.difficulty,
                    preview: nextDbQuestion.question?.slice(0, 50) + "..."
                });

                const db = await connect();
                await db.collection("sessions").updateOne(
                    { session_id },
                    { $set: { current_q_id: nextDbQuestion._id } }
                );
                
                return res.json({ 
                    action: "next_question", 
                    question: nextDbQuestion,
                    score: evalResult.score,
                    source: "database",
                    llm_suggestion: evalResult.question
                });
            } else {
                console.log("No database question found, using LLM-generated question");
                return res.json({ 
                    action: "next_question", 
                    question: {
                        question: evalResult.question,
                        topic: topic,
                        difficulty: difficulty,
                        _id: null
                    },
                    score: evalResult.score,
                    source: "llm_generated",
                    note: "No matching database question found"
                });
            }
        }
    } catch (err) {
        console.error("Error /answer:", err);
        res.status(500).json({ 
            error: err.message || String(err),
            type: "evaluation_error"
        });
    }
});

app.get("/debug/questions", async (req, res) => {
    try {
        const db = await connect();
        const questions = db.collection("aptitude_questions");
        
        const stats = {
            total: await questions.countDocuments(),
            topics: await questions.distinct("topic"),
            difficulties: await questions.distinct("difficulty"),
            sample: await questions.find({}).limit(2).project({
                _id: 1,
                topic: 1,
                difficulty: 1,
                question: 1,
                answer_key: 1
            }).toArray()
        };
        
        res.json(stats);
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

app.get("/health", (req, res) => {
    res.json({ status: "ok", timestamp: new Date() });
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
    console.log(`Server listening on port ${PORT}`);
    console.log(`Debug: http://localhost:${PORT}/debug/questions`);
    console.log(`Health: http://localhost:${PORT}/health`);
});