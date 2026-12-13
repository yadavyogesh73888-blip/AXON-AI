
const express = require("express");
const path = require("path");

const app = express();
const PORT = process.env.PORT || 3000;

// JSON request support
app.use(express.json());

// Serve MRS AI website files
app.use(express.static(__dirname));

// MRS AI Home Page
app.get("/", (req, res) => {
  res.sendFile(path.join(__dirname, "index.html"));
});

// MRS API Information
app.get("/api", (req, res) => {
  res.json({
    name: "MRS AI",
    fullName: "Maharaj Research System",
    founder: "Maharaj Yadav",
    version: "1.0.0",
    status: "online"
  });
});

// Health Check
app.get("/health", (req, res) => {
  res.json({
    status: "ok",
    server: "MRS API is running",
    website: "online"
  });
});

// Chat Demo API
app.post("/api/chat", (req, res) => {
  const { message, mode = "friendly" } = req.body;

  if (!message || typeof message !== "string") {
    return res.status(400).json({
      success: false,
      error: "Message is required"
    });
  }

  res.json({
    success: true,
    mode,
    message,
    reply: "Welcome to MRS AI! Real AI model connection is coming soon."
  });
});

// 404 Handler
app.use((req, res) => {
  res.status(404).json({
    error: "Route not found"
  });
});

// Start Server
app.listen(PORT, () => {
  console.log(`MRS AI running on port ${PORT}`);
});
