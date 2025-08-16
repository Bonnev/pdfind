const fs = require('fs');
const path = require('path');
const Database = require('better-sqlite3');
const { Worker } = require('worker_threads');

// Number of workers for each type (adjust based on CPU cores)
const WORKER_COUNT = Math.max(1, Math.floor(require('os').cpus().length / 2));

// Initialize SQLite database
const db = new Database('index.db');

// --- Database Schema Setup ---
// Documents table stores file path and filename.
// FTS5 virtual table stores only tokenized page text, doc_id, and page_number.
db.exec(`
PRAGMA journal_mode = WAL;          -- concurrent reads/writes
PRAGMA synchronous = NORMAL;

CREATE TABLE IF NOT EXISTS documents (
  id INTEGER PRIMARY KEY,
  path TEXT UNIQUE,
  filename TEXT
);

CREATE VIRTUAL TABLE IF NOT EXISTS pages_fts USING fts5(
  tokens,                 -- indexed tokens only
  doc_id UNINDEXED,       -- for lookup
  page_number UNINDEXED   -- for lookup
);
`);

// --- Prepared Statements ---
const insertDocStmt = db.prepare(`INSERT OR IGNORE INTO documents(path, filename) VALUES (?, ?)`);
const getDocIdStmt  = db.prepare(`SELECT id FROM documents WHERE path = ?`);
const insertFtsStmt = db.prepare(`INSERT INTO pages_fts(tokens, doc_id, page_number) VALUES (?, ?, ?)`);

/**
 * Tokenizes a string for FTS5 indexing.
 * Removes punctuation, lowercases, splits on whitespace.
 * @param {string} text
 * @returns {string} tokenized text
 */
function tokenize(text) {
  return text.replace(/[^\w\s]/g, ' ')
             .toLowerCase()
             .split(/\s+/)
             .filter(Boolean)
             .join(' ');
}

/**
 * Worker Pool class to manage a group of workers of the same type
 */
class WorkerPool {
  constructor(size, type) {
    this.workers = [];
    this.jobQueues = [];
    this.resolvers = [];
    for (let i = 0; i < size; i++) {
      const worker = new Worker('./worker.js', { workerData: { type } });
      this.workers.push(worker);
      this.jobQueues[i] = [];
      this.resolvers[i] = [];
      worker.on('message', (result) => {
        const resolver = this.resolvers[i].shift();
        if (resolver) {
          if (result.type === 'error') {
            resolver.reject(new Error(result.error));
          } else {
            resolver.resolve(result);
          }
        }
        // Process next job in queue
        this._processNext(i);
      });
    }
  }

  processJob(job) {
    // Find the least busy worker
    let minQueue = 0;
    for (let i = 1; i < this.jobQueues.length; i++) {
      if (this.jobQueues[i].length < this.jobQueues[minQueue].length) {
        minQueue = i;
      }
    }
    return new Promise((resolve, reject) => {
      this.jobQueues[minQueue].push(job);
      this.resolvers[minQueue].push({ resolve, reject });
      if (this.jobQueues[minQueue].length === 1) {
        this._processNext(minQueue);
      }
    });
  }

  _processNext(workerIdx) {
    if (this.jobQueues[workerIdx].length === 0) return;
    const job = this.jobQueues[workerIdx][0];
    this.workers[workerIdx].postMessage(job);
    this.jobQueues[workerIdx].shift();
  }

  terminate() {
    return Promise.all(this.workers.map(worker => worker.terminate()));
  }
}

// Create worker pools
const extractorPool = new WorkerPool(WORKER_COUNT, 'extractor');
const tokenizerPool = new WorkerPool(WORKER_COUNT, 'tokenizer');

/**
 * Adds a document and its pages to the database and FTS index.
 * @param {string} docPath - Path to the document
 * @param {string[]} tokenizedPages - Array of tokenized page texts
 */
const addDocument = db.transaction((docPath, tokenizedPages) => {
  const filename = path.basename(docPath);
  insertDocStmt.run(docPath, filename);
  const docId = getDocIdStmt.get(docPath).id;

  for (let i = 0; i < tokenizedPages.length; i++) {
    const tokens = tokenizedPages[i];
    insertFtsStmt.run(tokens, docId, i + 1);
  }
});

/**
 * Searches the FTS index for a query.
 * Returns page number, document path, filename, and a snippet.
 * @param {string} query - Search query
 * @param {number} [limit=50] - Max results
 * @returns {Array} search results
 */
function search(query, limit = 50) {
  const stmt = db.prepare(`
    SELECT f.page_number, d.path, d.filename,
           snippet(pages_fts, 0, '<b>', '</b>', '...', 20) AS snippet
    FROM pages_fts f
    JOIN documents d ON f.doc_id = d.id
    WHERE pages_fts MATCH ?
    ORDER BY rank
    LIMIT ?
  `);
  // Example: MATCH 'create NEAR/2 table' finds matches within 2 terms of each other
  return stmt.all(query, limit);
}

/**
 * Recursively finds all PDF files in a folder.
 * @param {string} dir - Directory to search
 * @returns {string[]} Array of absolute PDF file paths
 */
function findPdfFiles(dir) {
  let results = [];
  const list = fs.readdirSync(dir, { withFileTypes: true });
  for (const entry of list) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results = results.concat(findPdfFiles(fullPath));
    } else if (entry.isFile() && entry.name.toLowerCase().endsWith('.pdf')) {
      results.push(fullPath);
    }
  }
  return results;
}

/**
 * Checks if a document path is already indexed.
 * @param {string} relPath - Relative path to check
 * @returns {boolean} true if indexed, false otherwise
 */
function isIndexed(relPath) {
  return !!getDocIdStmt.get(relPath);
}

/**
 * Process a single PDF file through the worker pipeline
 * @param {string} absPath - Absolute path to PDF file
 * @param {string} relPath - Relative path for storage
 */
async function processPdfFile(absPath, relPath) {
  try {
    // Step 1: Extract PDF text using extractor worker
    const extractResult = await extractorPool.processJob({ filePath: absPath });
    if (!extractResult.pages || extractResult.pages.length === 0) {
      throw new Error('No pages extracted');
    }

    // Step 2: Tokenize extracted text using tokenizer worker
    const tokenizeResult = await tokenizerPool.processJob({ 
      filePath: relPath,
      pages: extractResult.pages 
    });

    // Step 3: Add to database
    addDocument(relPath, tokenizeResult.tokenizedPages);
    console.log(`Successfully indexed: ${relPath}`);
  } catch (err) {
    console.error(`Failed to process ${relPath}:`, err.message);
  }
}

/**
 * Indexes all PDF files found in a folder (recursively), skipping already indexed files.
 * Uses worker threads for parallel processing.
 * @param {string} currentDir - Directory to search for PDFs
 * @param {string} rootDir - Root directory for relative path calculation
 */
async function indexFolder(currentDir, rootDir) {
  const pdfFiles = findPdfFiles(currentDir);
  const tasks = [];

  for (const absPath of pdfFiles) {
    const relPath = path.relative(rootDir, absPath);
    if (isIndexed(relPath)) {
      console.log(`Skipping already indexed: ${relPath}`);
      continue;
    }
    console.log(`Queueing: ${relPath}`);
    tasks.push(processPdfFile(absPath, relPath));
  }

  // Process all files in parallel, but with controlled concurrency through worker pools
  await Promise.all(tasks);
  
  // Cleanup workers after indexing is complete
  await extractorPool.terminate();
  await tokenizerPool.terminate();
}

// --- Usage Example ---
(async function demo() {
  // Index all PDFs in the given folder recursively
  const rootDir = 'D:\\Books\\Categorized';
  const currentDir = 'D:\\Books\\Categorized\\Computing\\Database SQL';
  await indexFolder(currentDir, rootDir);

  // Search for phrase "create table"
  const results = search('scan method');
  console.log(results);
})();