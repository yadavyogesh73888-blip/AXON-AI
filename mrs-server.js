
const express = require("express");
const crypto = require("crypto");

const app = express();
app.use(express.json());

const PORT = process.env.PORT || 3000;

// MRS API basic information
app.get("/", (req, res) => {
  res.json({
    name: "MRS API",
    fullName: "Maharaj Research System",
    founder: "Maharaj Yadav",
    version: "0.1.0",
    status: "online"
  });
});

// Health check
app.get("/health", (req, res) => {
  res.json({
    status: "ok",
    server: "MRS API is running"
  });
});

// Chat API demo route
app.post("/api/chat", (req, res) => {
  const { message, mode = "friendly" } = req.body;

  if (!message) {
    return res.status(400).json({
      error: "Message is required"
    });
  }

  res.json({
    success: true,
    mode,
    message,
    reply: "MRS API chat endpoint is ready. AI model connection is not added yet."
  });
});

app.listen(PORT, () => {
  console.log(`MRS API running on port ${PORT}`);
});
