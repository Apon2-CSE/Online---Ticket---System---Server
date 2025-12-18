require("dotenv").config();
const express = require("express");
const cors = require("cors");
const admin = require("firebase-admin");
const { MongoClient, ObjectId, ServerApiVersion } = require("mongodb");
const Stripe = require("stripe");

// ======================
// ENV VALIDATION
// ======================
if (!process.env.STRIPE_SECRET_KEY) {
  throw new Error("STRIPE_SECRET_KEY missing in .env");
}

// ======================
// APP & STRIPE
// ======================
const app = express();
const stripe = new Stripe(process.env.STRIPE_SECRET_KEY);
const port = process.env.PORT || 3000;
const YOUR_DOMAIN = process.env.YOUR_DOMAIN;

// ======================
// MIDDLEWARE
// ======================
app.use(cors());
app.use(express.json());

// ======================
// FIREBASE ADMIN
// ======================
const decoded = Buffer.from(
  process.env.FIREBASE_SERVICE_KEY,
  "base64"
).toString("utf8");

const serviceAccount = JSON.parse(decoded);

admin.initializeApp({
  credential: admin.credential.cert(serviceAccount),
});

// ======================
// AUTH MIDDLEWARE
// ======================
const verifyFirebase = async (req, res, next) => {
  try {
    const authHeader = req.headers.authorization;
    if (!authHeader?.startsWith("Bearer ")) {
      return res.status(401).send({ message: "Unauthorized" });
    }

    const token = authHeader.split(" ")[1];
    const decodedUser = await admin.auth().verifyIdToken(token);
    req.user = decodedUser;
    next();
  } catch (err) {
    res.status(403).send({ message: "Invalid token" });
  }
};

// ======================
// MONGODB
// ======================
const uri = `mongodb+srv://${process.env.DB_USERNAME}:${process.env.DB_PASSWORD}@cluster0.mongodb.net/?retryWrites=true&w=majority`;

const client = new MongoClient(uri, {
  serverApi: {
    version: ServerApiVersion.v1,
    strict: true,
    deprecationErrors: true,
  },
});

async function run() {
  try {
    await client.connect();
    console.log("MongoDB Connected");

    const db = client.db("tickethive_db");
    const users = db.collection("users");
    const tickets = db.collection("tickets");
    const bookings = db.collection("bookings");
    const transactions = db.collection("transactions");

    // ======================
    // REGISTER
    // ======================
    app.post("/register", async (req, res) => {
      const { name, email } = req.body;
      const exists = await users.findOne({ email });
      if (exists) return res.send({ success: false });

      await users.insertOne({ name, email, role: "user" });
      res.send({ success: true });
    });

    // ======================
    // CREATE CHECKOUT SESSION
    // ======================
    app.post("/create-checkout-session", verifyFirebase, async (req, res) => {
      const { ticketId, bookingId } = req.body;

      const ticket = await tickets.findOne({ _id: new ObjectId(ticketId) });
      const booking = await bookings.findOne({ _id: new ObjectId(bookingId) });

      const amount =
        Number(ticket.pricePerUnit) * Number(booking.quantity) * 100;

      const session = await stripe.checkout.sessions.create({
        payment_method_types: ["card"],
        line_items: [
          {
            price_data: {
              currency: "usd",
              product_data: { name: ticket.title },
              unit_amount: amount,
            },
            quantity: 1,
          },
        ],
        metadata: {
          ticketId: ticketId,
          bookingId: bookingId,
          quantity: booking.quantity,
          email: booking.email,
          title: ticket.title,
        },
        mode: "payment",
        customer_email: booking.email,
        success_url: `${YOUR_DOMAIN}/payment-success?sessionId={CHECKOUT_SESSION_ID}`,
        cancel_url: `${YOUR_DOMAIN}/payment-cancel`,
      });

      res.send({ url: session.url });
    });

    // ======================
    // VERIFY PAYMENT
    // ======================
    app.get("/payment-status", verifyFirebase, async (req, res) => {
      const { sessionId } = req.query;

      const session = await stripe.checkout.sessions.retrieve(sessionId);

      if (session.payment_status !== "paid") {
        return res.send({ success: false });
      }

      await bookings.updateOne(
        { _id: new ObjectId(session.metadata.bookingId) },
        { $set: { status: "paid" } }
      );

      await tickets.updateOne(
        { _id: new ObjectId(session.metadata.ticketId) },
        { $inc: { quantity: -Number(session.metadata.quantity) } }
      );

      await transactions.insertOne({
        ...session.metadata,
        createdAt: new Date(),
        id: session.id,
        amount_total: session.amount_total / 100,
      });

      res.send({ success: true });
    });
  } catch (err) {
    console.error(err);
  }
}

run();

// ======================
// ROOT
// ======================
app.get("/", (req, res) => {
  res.send("Ticket Booking Server Running 🚀");
});

app.listen(port, () => {
  console.log(`Server running on port ${port}`);
});
