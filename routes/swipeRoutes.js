const express = require("express");
const pool = require("../db");

const router = express.Router();

router.post("/", async (req, res) => {
  try {
    const { swiper_cat_id, target_cat_id, action } = req.body;

    if (!swiper_cat_id || !target_cat_id || !action) {
      return res.status(400).json({
        message: "swiper_cat_id, target_cat_id and action are required"
      });
    }

    if (swiper_cat_id === target_cat_id) {
      return res.status(400).json({
        message: "A cat cannot swipe on itself"
      });
    }

    if (!["like", "pass"].includes(action)) {
      return res.status(400).json({
        message: "Action must be like or pass"
      });
    }

    // Save the swipe
    await pool.query(
      `INSERT INTO swipes
       (swiper_cat_id, target_cat_id, action)
       VALUES ($1, $2, $3)
       ON CONFLICT (swiper_cat_id, target_cat_id)
       DO UPDATE SET action = EXCLUDED.action`,
      [swiper_cat_id, target_cat_id, action]
    );

    // If it is a pass, there is no match
    if (action === "pass") {
      return res.json({
        message: "Passed",
        match: false
      });
    }

    // Check whether the other cat has already liked this cat
    const oppositeSwipe = await pool.query(
      `SELECT id
       FROM swipes
       WHERE swiper_cat_id = $1
       AND target_cat_id = $2
       AND action = 'like'`,
      [target_cat_id, swiper_cat_id]
    );

    if (oppositeSwipe.rows.length === 0) {
      return res.json({
        message: "Liked successfully",
        match: false
      });
    }

    // Prevent duplicate matches
    const existingMatch = await pool.query(
      `SELECT id
       FROM matches
       WHERE (cat1_id = $1 AND cat2_id = $2)
          OR (cat1_id = $2 AND cat2_id = $1)`,
      [swiper_cat_id, target_cat_id]
    );

    if (existingMatch.rows.length > 0) {
      return res.json({
        message: "Already matched",
        match: true,
        match_id: existingMatch.rows[0].id
      });
    }

    // Create match
    const match = await pool.query(
      `INSERT INTO matches (cat1_id, cat2_id)
       VALUES ($1, $2)
       RETURNING id, cat1_id, cat2_id, created_at`,
      [swiper_cat_id, target_cat_id]
    );

    res.status(201).json({
      message: "It's a match! ❤️🐱",
      match: true,
      match_data: match.rows[0]
    });

  } catch (error) {
    console.error("Swipe error:", error);

    res.status(500).json({
      message: "Failed to process swipe"
    });
  }
});

module.exports = router;