// Tasks to test models with. Each stands alone and asks for enough
// output to give a steady speed.
export const tasks = [
  ["LRU cache", "Write a clean Python LRU cache with brief docstrings and 3 assertions at the bottom."],
  ["Rate limiter", "Implement a thread-safe token bucket rate limiter in Go. Support a burst size and a refill rate, add a Wait method that respects context cancellation, and include table-driven tests."],
  ["SQL query tuning", "A PostgreSQL table orders(id, customer_id, status, total, created_at) has 200 million rows. Write a query for the top 10 customers by paid revenue in each of the last 12 months. Then propose indexes and explain how each one changes the query plan."],
  ["Race condition", "Explain how a race condition can occur when two requests withdraw money from the same bank account. Show the faulty code in Java, then fix it in three ways: a lock, a database transaction and optimistic locking. Compare the trade-offs."],
  ["REST API", "Build a REST API for a to-do list in TypeScript with Express. Include create, list with pagination, update and delete, input validation, consistent error responses and an in-memory store. Return the complete code."],
  ["Dockerfile", "Write a production Dockerfile for a Python FastAPI service. Use a multi-stage build, a non-root user, a health check and good layer caching. Explain every decision after the code."],
  ["CI pipeline", "Write a GitHub Actions workflow for a Rust project that runs formatting, linting and tests on Linux and macOS, caches dependencies, and publishes release binaries when a version tag is pushed. Explain each job."],
  ["URL shortener design", "Design a URL shortener that handles 10,000 redirects per second. Cover the API, data model, ID generation, caching, database choice, scaling and failure handling. Estimate storage for 5 years."],
  ["Binary search tree", "Implement a generic binary search tree in Rust with insert, contains, remove and in-order iteration. Avoid unsafe code, and add unit tests that cover removing a node with two children."],
  ["Debounce hook", "Write a React search box in TypeScript that debounces input, cancels outdated requests, and shows loading, empty and error states. Include the custom hook and explain how it avoids stale results."],
  ["Log parser", "Write a Python command-line tool that reads a large nginx access log line by line and reports requests per minute, the 10 slowest endpoints and the error rate per status code. Keep memory use constant and add type hints."],
  ["Memory leak", "A Node.js service grows from 200 MB to 2 GB of memory within a day. Describe a step-by-step investigation, the tools and commands to use, the five most likely causes, and a code example with a fix for each cause."],
  ["Kubernetes deployment", "Write Kubernetes manifests for a stateless web service with 3 replicas: Deployment, Service, Ingress, HorizontalPodAutoscaler and PodDisruptionBudget. Include probes and resource limits, and explain the values you chose."],
  ["Shortest path", "Implement Dijkstra's algorithm in C++ with a priority queue. Return both the distance and the path, handle unreachable nodes, analyse the complexity, and add a small example graph with its expected output."],
  ["Refactoring", "Write a deliberately messy 40-line Python function that calculates an invoice with discounts, tax and shipping. Then refactor it step by step into clean, testable functions, explain each step, and add unit tests."],
  ["Job queue", "Implement a background job queue in Python with asyncio. Support a fixed number of workers, retries with exponential backoff and jitter, a dead-letter list and graceful shutdown. Include a runnable demo."],
  ["Login security", "Design a secure login for a web application. Cover password hashing, sessions versus JWTs, cookies, CSRF, brute-force protection, password reset and two-factor login. Give a code example for hashing and verifying a password."],
  ["Zero-downtime migration", "Plan a zero-downtime migration that splits a full_name column into first_name and last_name in a busy PostgreSQL database. Give the SQL and the application change for each phase, plus how to roll back."],
  ["PID controller", "Implement a PID controller in C for a motor speed control loop running at 1 kHz. Include output limits, anti-windup and a filtered derivative term. Explain how to tune it, and simulate a step response of a simple motor model."],
  ["LLM inference server", "Explain how an LLM inference server handles many users at once. Cover prefill and decode, the KV cache, continuous batching, paged attention, speculative decoding and quantization, and how each one affects TTFT and tokens per second."],
];

// The page should appear while it is written, and it has no network.
export const RULES =
  " Return one HTML file with inline CSS and JavaScript and no external files, fonts or images. Put each section's <style> right before that section, so that the page appears while you write it, and do not hide content behind scroll effects.";
export const DRAWING = " Return only the SVG code with viewBox=\"0 0 1280 800\", and draw from the background to the details.";

/** Tasks whose answer is something to look at. */
export const pageTasks = [
  ["Coffee shop", "Build a warm, modern landing page for a small coffee shop: hero, menu with prices, our story, opening hours and footer." + RULES],
  ["AI startup", "Build a bold landing page for a startup that runs AI models on your own hardware: hero, three benefits, a comparison table, pricing and a call to action." + RULES],
  ["Sales dashboard", "Build a sales dashboard with sample data: four key figures, a bar chart, a line chart drawn with SVG, and a table of recent orders." + RULES],
  ["Travel magazine", "Build a travel magazine page about Iceland with large headlines, illustrations drawn in CSS or SVG, three stories and a packing list." + RULES],
  ["Solar system", "Build an animated solar system: the sun, eight planets orbiting at different speeds, stars in the background and a slider for the speed." + RULES],
  ["Snake game", "Build a polished Snake game on a canvas with score, high score, increasing speed, a restart button and an attract mode in which the snake plays by itself until a key is pressed." + RULES],
  ["Robot drawing", "Draw a friendly robot riding a bicycle through a city at sunset as SVG." + DRAWING],
  ["Mountain drawing", "Draw a mountain lake at night as SVG, with a cabin, a glowing window, pine trees, stars and the moon reflected in the water." + DRAWING],
];
