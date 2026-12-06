// Reads the decision tree in model.h (plain if/else C) and runs it in JavaScript.
// Used by the server (explanations, version check) and by tools/simulate.js,
// so there is one parser and the web side always matches what the board runs.

const fs = require("fs");
const path = require("path");

const FEATURES = ["temperature", "humidity", "aqi"];

// model.h may sit in EcoNetFW/ or inside the sketch folder EcoNetFW/EcoNet/
function findModelFile(root) {
    const fwDir = path.join(root, "EcoNetFW");
    const candidates = [
        path.join(fwDir, "model.h"),
        path.join(fwDir, "EcoNet", "model.h")
    ];
    const direct = candidates.find((f) => fs.existsSync(f));
    if (direct) return direct;

    // The sketch folder can be nested (EcoNetFW/EcoNet/EcoNet2/model.h): search a few levels down.
    const walk = (dir, depth) => {
        let entries;
        try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return null; }
        const here = entries.find((e) => e.isFile() && e.name === "model.h");
        if (here) return path.join(dir, here.name);
        if (depth === 0) return null;
        for (const e of entries) {
            if (e.isDirectory()) {
                const found = walk(path.join(dir, e.name), depth - 1);
                if (found) return found;
            }
        }
        return null;
    };
    return walk(fwDir, 4) || candidates[0];
}

function tokenize(source) {
    const body = source.replace(/^\s*#.*$/gm, "");
    const tokens = body.match(/"[^"]*"|<=|>=|[A-Za-z_][A-Za-z0-9_]*|-?\d+(?:\.\d+)?|[{}();<>]/g);
    return tokens || [];
}

// Builds { feature, threshold, left, right } nodes and { label } leaves.
function parseTree(source) {
    const tokens = tokenize(source);
    let pos = 0;

    const peek = () => tokens[pos];
    const take = (expected) => {
        const tok = tokens[pos++];
        if (expected !== undefined && tok !== expected) {
            throw new Error(`model.h: expected "${expected}" but found "${tok}" (token ${pos})`);
        }
        return tok;
    };

    function parseBlock(isRoot = false) {
        take("{");
        const node = parseNode();
        // The function body may end with an unreachable fallback (return "SAFE";).
        if (isRoot) while (pos < tokens.length && peek() !== "}") pos++;
        take("}");
        return node;
    }

    function parseNode() {
        if (peek() === "return") {
            take("return");
            const label = take().replace(/"/g, "");
            take(";");
            return { label };
        }
        take("if");
        take("(");
        const feature = take();
        if (!FEATURES.includes(feature)) throw new Error(`model.h: unknown feature "${feature}"`);
        take("<=");
        const threshold = Number(take());
        take(")");
        const left = parseBlock();
        take("else");
        const right = parseBlock();
        return { feature, threshold, left, right };
    }

    // skip the signature: String predictRisk(float ..., float ..., float ...)
    while (pos < tokens.length && tokens[pos] !== "{") pos++;
    if (pos >= tokens.length) throw new Error("model.h: no predictRisk body found");
    return parseBlock(true);
}

function explainWith(tree, input) {
    const steps = [];
    let node = tree;
    while (!node.label) {
        const value = Number(input[node.feature]);
        const goLeft = value <= node.threshold;
        steps.push({
            feature: node.feature,
            op: goLeft ? "<=" : ">",
            threshold: node.threshold,
            value
        });
        node = goLeft ? node.left : node.right;
    }
    return { status: node.label, steps };
}

const UNITS = { temperature: "°C", humidity: "%", aqi: "" };

function describeStep(s) {
    const unit = UNITS[s.feature];
    return `${s.feature} ${s.op} ${s.threshold}${unit} (now ${s.value}${unit})`;
}

function countLeaves(node) {
    return node.label ? 1 : countLeaves(node.left) + countLeaves(node.right);
}

function depth(node) {
    return node.label ? 0 : 1 + Math.max(depth(node.left), depth(node.right));
}

// Loads model.h and re-reads it automatically when the file changes (after retraining).
function createModel(file) {
    let mtime = 0;
    let tree = null;
    let version = null;

    function refresh() {
        const stat = fs.statSync(file);
        if (tree && stat.mtimeMs === mtime) return;
        const source = fs.readFileSync(file, "utf8");
        tree = parseTree(source);
        version = (source.match(/#define\s+MODEL_VER\s+"([^"]+)"/) || [])[1] || null;
        mtime = stat.mtimeMs;
    }

    return {
        file,
        get version() { refresh(); return version; },
        get leaves() { refresh(); return countLeaves(tree); },
        get depth() { refresh(); return depth(tree); },
        predict(temperature, humidity, aqi) {
            refresh();
            return explainWith(tree, { temperature, humidity, aqi }).status;
        },
        explain(temperature, humidity, aqi) {
            refresh();
            const result = explainWith(tree, { temperature, humidity, aqi });
            return { ...result, text: result.steps.map(describeStep).join(" and ") };
        }
    };
}

module.exports = { createModel, findModelFile, parseTree, describeStep };
