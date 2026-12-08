export interface TemplateFile {
  path: string;
  content: string;
}

const BASE_STYLES = `:root {
  color-scheme: dark;
  --bg: #07080d;
  --panel: #0f1220;
  --border: #1f2537;
  --text: #e8ecf6;
  --muted: #9aa4bf;
  --accent: #2f6bff;
  --accent-2: #7b5cff;
}
* { box-sizing: border-box; }
body {
  margin: 0;
  font-family: ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif;
  background: var(--bg);
  color: var(--text);
  min-height: 100vh;
}
.container { max-width: 960px; margin: 0 auto; padding: 48px 20px; }
h1 { font-size: 32px; margin: 0 0 12px; }
p { color: var(--muted); line-height: 1.6; }
button {
  background: var(--accent);
  border: 0;
  color: white;
  padding: 10px 18px;
  border-radius: 10px;
  font-size: 15px;
  cursor: pointer;
}
button:hover { background: #1f56e0; }
.card {
  background: var(--panel);
  border: 1px solid var(--border);
  border-radius: 16px;
  padding: 24px;
  margin-top: 24px;
}
`;

export const TEMPLATES: Record<string, { name: string; description: string; files: TemplateFile[]; previewPath: string }> = {
  blank: {
    name: 'Blank web app',
    description: 'Minimal HTML, CSS and JavaScript starter',
    previewPath: 'index.html',
    files: [
      {
        path: 'index.html',
        content: `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>My NOVA project</title>
    <link rel="stylesheet" href="styles.css" />
  </head>
  <body>
    <main class="container">
      <h1>Hello from NOVA</h1>
      <p>Edit <code>index.html</code>, <code>styles.css</code> or <code>app.js</code> in the code editor.</p>
      <div class="card">
        <button id="action">Click me</button>
        <p id="out">Nothing happened yet.</p>
      </div>
    </main>
    <script src="app.js"></script>
  </body>
</html>
`,
      },
      { path: 'styles.css', content: BASE_STYLES },
      {
        path: 'app.js',
        content: `const button = document.getElementById('action');
const out = document.getElementById('out');
let clicks = 0;
button.addEventListener('click', () => {
  clicks += 1;
  out.textContent = \`You clicked \${clicks} time\${clicks === 1 ? '' : 's'}.\`;
});
`,
      },
    ],
  },
  landing: {
    name: 'Landing page',
    description: 'Responsive marketing page with hero and feature cards',
    previewPath: 'index.html',
    files: [
      {
        path: 'index.html',
        content: `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>Nebula — ship faster</title>
    <link rel="stylesheet" href="styles.css" />
  </head>
  <body>
    <header class="nav">
      <span class="logo">Nebula</span>
      <nav><a href="#features">Features</a><a href="#contact">Contact</a></nav>
    </header>
    <section class="hero">
      <h1>Ship your next product in days, not months</h1>
      <p>Nebula gives small teams the tooling of a large engineering org.</p>
      <a class="cta" href="#features">Get started</a>
    </section>
    <section id="features" class="features">
      <article><h3>Fast by default</h3><p>Edge-ready builds with zero configuration.</p></article>
      <article><h3>Secure</h3><p>Server-side authorization on every request.</p></article>
      <article><h3>Observable</h3><p>Structured logs and clear error states.</p></article>
    </section>
    <footer id="contact">© <span id="year"></span> Nebula</footer>
    <script src="app.js"></script>
  </body>
</html>
`,
      },
      {
        path: 'styles.css',
        content: `${BASE_STYLES}
.nav { display: flex; align-items: center; justify-content: space-between; padding: 20px 32px; border-bottom: 1px solid var(--border); }
.logo { font-weight: 700; letter-spacing: 0.5px; }
.nav a { color: var(--muted); text-decoration: none; margin-left: 20px; font-size: 14px; }
.nav a:hover { color: var(--text); }
.hero { padding: 96px 24px 64px; text-align: center; }
.hero h1 { font-size: clamp(28px, 5vw, 48px); max-width: 720px; margin: 0 auto 16px; }
.hero p { max-width: 560px; margin: 0 auto 28px; }
.cta { display: inline-block; background: var(--accent); color: #fff; text-decoration: none; padding: 12px 24px; border-radius: 10px; }
.features { display: grid; gap: 16px; grid-template-columns: repeat(auto-fit, minmax(220px, 1fr)); max-width: 960px; margin: 0 auto; padding: 24px; }
.features article { background: var(--panel); border: 1px solid var(--border); border-radius: 14px; padding: 20px; }
footer { text-align: center; color: var(--muted); padding: 40px; font-size: 13px; }
`,
      },
      {
        path: 'app.js',
        content: `document.getElementById('year').textContent = String(new Date().getFullYear());
`,
      },
    ],
  },
  todo: {
    name: 'Task app',
    description: 'Interactive task list with local persistence',
    previewPath: 'index.html',
    files: [
      {
        path: 'index.html',
        content: `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>Tasks</title>
    <link rel="stylesheet" href="styles.css" />
  </head>
  <body>
    <main class="container">
      <h1>Tasks</h1>
      <form id="form">
        <input id="input" placeholder="What needs doing?" autocomplete="off" />
        <button type="submit">Add</button>
      </form>
      <ul id="list"></ul>
      <p id="empty">No tasks yet.</p>
    </main>
    <script src="app.js"></script>
  </body>
</html>
`,
      },
      {
        path: 'styles.css',
        content: `${BASE_STYLES}
form { display: flex; gap: 10px; margin-bottom: 20px; }
input { flex: 1; padding: 12px; border-radius: 10px; border: 1px solid var(--border); background: var(--panel); color: var(--text); }
ul { list-style: none; padding: 0; margin: 0; }
li { display: flex; justify-content: space-between; align-items: center; padding: 12px 16px; background: var(--panel); border: 1px solid var(--border); border-radius: 12px; margin-bottom: 8px; }
li.done span { text-decoration: line-through; color: var(--muted); }
li button { background: transparent; color: #ff6b6b; padding: 4px 8px; }
`,
      },
      {
        path: 'app.js',
        content: `const KEY = 'nova-tasks';
const list = document.getElementById('list');
const empty = document.getElementById('empty');
const input = document.getElementById('input');
let tasks = JSON.parse(localStorage.getItem(KEY) || '[]');

function render() {
  list.innerHTML = '';
  empty.style.display = tasks.length ? 'none' : 'block';
  tasks.forEach((task, index) => {
    const li = document.createElement('li');
    if (task.done) li.className = 'done';
    const label = document.createElement('span');
    label.textContent = task.title;
    label.style.cursor = 'pointer';
    label.addEventListener('click', () => {
      tasks[index].done = !tasks[index].done;
      save();
    });
    const remove = document.createElement('button');
    remove.textContent = 'Delete';
    remove.addEventListener('click', () => {
      tasks.splice(index, 1);
      save();
    });
    li.append(label, remove);
    list.append(li);
  });
}

function save() {
  localStorage.setItem(KEY, JSON.stringify(tasks));
  render();
}

document.getElementById('form').addEventListener('submit', (event) => {
  event.preventDefault();
  const title = input.value.trim();
  if (!title) return;
  tasks.push({ title, done: false });
  input.value = '';
  save();
});

render();
`,
      },
    ],
  },
};

export const TEMPLATE_KEYS = Object.keys(TEMPLATES);
