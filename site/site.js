/* ---- interactive blast radius graph ---- */
const svg = document.getElementById('graph');
const pill = document.getElementById('riskPill');
const NS = 'http://www.w3.org/2000/svg';

const nodes = [
  {id:'auth.verify',      x:95,  y:70},
  {id:'user.get',         x:250, y:52},
  {id:'api./checkout',    x:420, y:60,  api:true},
  {id:'cart.total',       x:150, y:165},
  {id:'pay.charge',       x:300, y:150},
  {id:'db.Order',         x:445, y:170},
  {id:'tax.calc',         x:80,  y:265},
  {id:'pay.refund',       x:230, y:275},
  {id:'test_payments',    x:395, y:285, test:true},
  {id:'notify.email',     x:480, y:300}
];
const edges = [
  [0,1],[1,2],[3,4],[4,2],[4,5],[6,3],[3,7],[7,4],[8,4],[8,7],[5,9],[4,9],[0,4]
];

// adjacency: edge [a,b] means a -> b (b depends on / is reached from a)
const adj = {};
edges.forEach(([a,b])=>{ (adj[a]=adj[a]||[]).push(b); (adj[b]=adj[b]||[]).push(a); });

// draw edges
const edgeEls = edges.map(([a,b])=>{
  const l = document.createElementNS(NS,'line');
  l.setAttribute('x1',nodes[a].x); l.setAttribute('y1',nodes[a].y);
  l.setAttribute('x2',nodes[b].x); l.setAttribute('y2',nodes[b].y);
  l.setAttribute('class','edge');
  svg.appendChild(l);
  return l;
});

// draw nodes
const nodeEls = nodes.map((n,i)=>{
  const g = document.createElementNS(NS,'g');
  g.setAttribute('class','node');
  const c = document.createElementNS(NS,'circle');
  c.setAttribute('cx',n.x); c.setAttribute('cy',n.y); c.setAttribute('r',10);
  const t = document.createElementNS(NS,'text');
  t.setAttribute('x',n.x); t.setAttribute('y',n.y+24);
  t.setAttribute('text-anchor','middle');
  t.textContent = n.id;
  g.appendChild(c); g.appendChild(t);
  g.addEventListener('click',()=>detonate(i));
  svg.appendChild(g);
  return g;
});

function bfs(start){
  const dist = {}; dist[start]=0;
  const q=[start];
  while(q.length){
    const cur=q.shift();
    (adj[cur]||[]).forEach(nb=>{
      if(dist[nb]===undefined){ dist[nb]=dist[cur]+1; q.push(nb); }
    });
  }
  return dist;
}

let timers=[];
function detonate(origin){
  timers.forEach(clearTimeout); timers=[];
  // reset
  nodeEls.forEach(g=>g.classList.remove('hit','origin'));
  edgeEls.forEach(l=>l.classList.remove('hit'));
  svg.querySelectorAll('.pulse').forEach(p=>p.remove());

  const dist = bfs(origin);
  nodeEls[origin].classList.add('origin');

  // pulse ring at origin
  const p=document.createElementNS(NS,'circle');
  p.setAttribute('cx',nodes[origin].x); p.setAttribute('cy',nodes[origin].y);
  p.setAttribute('r',26); p.setAttribute('class','pulse');
  svg.appendChild(p);
  timers.push(setTimeout(()=>p.remove(),1300));

  const maxD = Math.max(...Object.values(dist));
  for(let d=0; d<=maxD; d++){
    timers.push(setTimeout(()=>{
      Object.keys(dist).forEach(k=>{
        if(dist[k]===d) nodeEls[k].classList.add('hit');
      });
      edges.forEach(([a,b],ei)=>{
        const da=dist[a], db=dist[b];
        if(da!==undefined && db!==undefined && Math.max(da,db)===d && Math.abs(da-db)===1)
          edgeEls[ei].classList.add('hit');
      });
    }, d*260));
  }

  // risk score: weighted like the real formula
  const affected = Object.keys(dist).filter(k=>+k!==origin);
  const apis  = affected.filter(k=>nodes[k].api).length;
  const tests = affected.filter(k=>nodes[k].test).length;
  const callers = affected.length;
  const depth = maxD;
  const risk = (0.4*callers + 0.3*apis*3 + 0.2*tests*3 + 0.1*depth).toFixed(1);

  timers.push(setTimeout(()=>{
    pill.textContent = `risk: ${risk} · ${callers} affected · depth ${depth}`;
    pill.classList.add('hot');
  }, maxD*260+150));
}

// auto-demo once on load
setTimeout(()=>detonate(4), 900);

// Wake the free-tier API server while the visitor reads, so "Launch app" is fast.
try { fetch('https://blast-radius-nwtn.onrender.com/health', { mode: 'no-cors', cache: 'no-store' }); } catch (e) {}
