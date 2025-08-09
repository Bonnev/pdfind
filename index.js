const fs = require('fs');
const path = require('path');
const { extractWithPdfjs } = require('./pdfTools');
const Database = require('better-sqlite3');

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
 * Adds a document and its pages to the database and FTS index.
 * @param {string} docPath - Path to the document
 * @param {string[]} pagesArray - Array of page texts
 */
const addDocument = db.transaction((docPath, pagesArray) => {
  const filename = path.basename(docPath);
  insertDocStmt.run(docPath, filename);
  const docId = getDocIdStmt.get(docPath).id;

  for (let i = 0; i < pagesArray.length; i++) {
    const pageText = pagesArray[i];
    const tokens = tokenize(pageText);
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
 * Indexes all PDF files found in a folder (recursively), skipping already indexed files.
 * @param {string} currentDir - Directory to search for PDFs
 * @param {string} rootDir - Root directory for relative path calculation
 */
async function indexFolder(currentDir, rootDir) {
  const pdfFiles = findPdfFiles(currentDir);
  for (const absPath of pdfFiles) {
    const relPath = path.relative(rootDir, absPath);
    if (isIndexed(relPath)) {
      console.log(`Skipping already indexed: ${relPath}`);
      continue;
    }
    console.log(`Indexing: ${relPath}`);
    try {
      const pagesArray = await extractWithPdfjs(absPath);
      addDocument(relPath, pagesArray);
    } catch (err) {
      console.error(`Failed to index ${relPath}:`, err.message);
    }
  }
}

// --- Usage Example ---
(async function demo() {
  // Index all PDFs in the given folder recursively
  const rootDir = 'D:\\Books\\Categorized';
  const currentDir = 'D:\\Books\\Categorized\\Computing\\Docker';
  await indexFolder(currentDir, rootDir);

  // Search for phrase "create table"
  const results = search('"create table"');
  console.log(results);
})();