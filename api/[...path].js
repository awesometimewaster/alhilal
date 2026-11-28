const handleRequest = require("../server");

module.exports = (req, res) => {
  // Ensure pathname is always /api/... even if Vercel passes req.query.path
  if (req.url && !req.url.startsWith("/api/")) {
    const clean = req.url.startsWith("/") ? req.url : "/" + req.url;
    req.url = "/api" + (clean === "/" ? "" : clean);
  }
  return handleRequest(req, res);
};
