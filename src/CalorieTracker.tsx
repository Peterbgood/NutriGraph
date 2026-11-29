import React, { useState, useEffect, useMemo, useRef } from 'react';
import { db } from './firebase';
import {
  collection, query, onSnapshot, addDoc,
  deleteDoc, doc, updateDoc, orderBy
} from "firebase/firestore";
import {
  Chart as ChartJS, CategoryScale, LinearScale, BarElement,
  Title, Tooltip, Legend, LineElement, PointElement, Filler
} from 'chart.js';
import { Bar, Line } from 'react-chartjs-2';
import { HealthLog, PresetCategory } from './types';
import FOOD_PRESETS_DATA from './presets.json';

const FOOD_PRESETS = FOOD_PRESETS_DATA as unknown as PresetCategory[];
const PROTEIN_GOAL = 140;
const MAX_FILL_LABEL = 'Daily Max Fill';

ChartJS.register(CategoryScale, LinearScale, BarElement, LineElement, PointElement, Title, Tooltip, Legend, Filler);

const getLocalDate = (date = new Date()) => date.toLocaleDateString('en-CA');

const getGoalForDate = (dateStr: string) => {
  const day = new Date(dateStr + 'T00:00:00').getDay();
  return (day === 0 || day === 5 || day === 6) ? 2400 : 1700;
};

const fmtDate = (dateStr: string) => {
  const d = new Date(dateStr + 'T00:00:00');
  const today = getLocalDate();
  const yest = getLocalDate(new Date(Date.now() - 86400000));
  const label = d.toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' });
  if (dateStr === today) return `Today · ${label}`;
  if (dateStr === yest) return `Yesterday · ${label}`;
  return label;
};

interface UndoState {
  id: string;
  wasNew: boolean;
  prevCount: number;
  prevCalories: number;
  prevProtein: number;
  label: string;
}

const CalorieTracker: React.FC = () => {
  const [logs, setLogs] = useState<HealthLog[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [selectedDate, setSelectedDate] = useState(getLocalDate());
  const [food, setFood] = useState('');
  const [calories, setCalories] = useState('');
  const [proteinInput, setProteinInput] = useState('');
  const [search, setSearch] = useState('');
  const [weight, setWeight] = useState('');
  const [showTrends, setShowTrends] = useState(false);
  const [undoOp, setUndoOp] = useState<UndoState | null>(null);
  const undoTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const formRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const q = query(collection(db, "health_logs"), orderBy("sortOrder", "asc"));
    const unsubscribe = onSnapshot(q, (snapshot) => {
      const data = snapshot.docs.map(d => ({ id: d.id, ...d.data() } as HealthLog));
      setLogs(data);
      setLoaded(true);
    });
    return () => unsubscribe();
  }, []);

  const dayLogs = useMemo(
    () => logs.filter(l => l.date === selectedDate && l.type === 'food'),
    [logs, selectedDate]
  );
  const dailyTotal = useMemo(() => dayLogs.reduce((s, l) => s + l.calories, 0), [dayLogs]);
  const dailyProtein = useMemo(
    () => Math.round(dayLogs.reduce((s, l) => s + (l.protein || 0), 0)),
    [dayLogs]
  );
  const goal = getGoalForDate(selectedDate);
  const remaining = goal - dailyTotal;

  const rollingSurplus = useMemo(() => {
    const selDateObj = new Date(selectedDate + 'T00:00:00');
    const startOfWeek = new Date(selDateObj);
    const dayNum = selDateObj.getDay();
    const diffToMonday = dayNum === 0 ? 6 : dayNum - 1;
    startOfWeek.setDate(selDateObj.getDate() - diffToMonday);
    let net = 0;
    const cur = new Date(startOfWeek);
    while (cur <= selDateObj) {
      const dStr = getLocalDate(cur);
      net += getGoalForDate(dStr) - logs.filter(l => l.date === dStr && l.type === 'food').reduce((s, l) => s + l.calories, 0);
      cur.setDate(cur.getDate() + 1);
    }
    return net;
  }, [logs, selectedDate]);

  // Your staples: most frequently logged foods, with per-unit values.
  const staples = useMemo(() => {
    const map = new Map<string, { name: string; unitCal: number; unitPro: number; days: number }>();
    logs.filter(l => l.type === 'food' && l.food !== MAX_FILL_LABEL).forEach(l => {
      const key = l.food.toLowerCase();
      const count = l.count || 1;
      const entry = map.get(key);
      if (entry) entry.days += 1;
      else map.set(key, {
        name: l.food,
        unitCal: Math.round(l.calories / count),
        unitPro: Math.round((l.protein || 0) / count),
        days: 1
      });
    });
    return [...map.values()].sort((a, b) => b.days - a.days).slice(0, 8);
  }, [logs]);

  const searchResults = useMemo(() => {
    const s = search.trim().toLowerCase();
    if (!s) return [];
    const out: { name: string; calories: number; protein: number }[] = [];
    FOOD_PRESETS.forEach(cat => cat.items.forEach(it => {
      if (it.name.toLowerCase().includes(s)) out.push({ name: it.name, calories: it.calories, protein: it.protein || 0 });
    }));
    return out.slice(0, 10);
  }, [search]);

  const armUndo = (u: UndoState) => {
    setUndoOp(u);
    if (undoTimer.current) clearTimeout(undoTimer.current);
    undoTimer.current = setTimeout(() => setUndoOp(null), 9000);
  };

  const addFood = async (name: string, cal: number, pro: number) => {
    const f = name.trim();
    if (!f || !cal || cal <= 0) return;
    const existing = dayLogs.find(l => l.food.toLowerCase() === f.toLowerCase());
    if (existing && existing.id) {
      const cur = existing.count || 1;
      const unitCal = existing.calories / cur;
      const unitPro = (existing.protein || 0) / cur;
      await updateDoc(doc(db, "health_logs", existing.id), {
        count: cur + 1,
        calories: Math.round(unitCal * (cur + 1)),
        protein: Math.round(unitPro * (cur + 1))
      });
      armUndo({ id: existing.id, wasNew: false, prevCount: cur, prevCalories: existing.calories, prevProtein: existing.protein || 0, label: f });
    } else {
      const isCoffee = f.toLowerCase() === 'coffee';
      const ref = await addDoc(collection(db, "health_logs"), {
        date: selectedDate, food: f, calories: cal, protein: pro || 0,
        type: 'food', weight: 0, count: 1,
        sortOrder: isCoffee ? -Date.now() : Date.now()
      });
      armUndo({ id: ref.id, wasNew: true, prevCount: 0, prevCalories: 0, prevProtein: 0, label: f });
    }
  };

  const changeCount = async (log: HealthLog, delta: number) => {
    if (!log.id) return;
    const cur = log.count || 1;
    const next = cur + delta;
    if (next <= 0) {
      await deleteDoc(doc(db, "health_logs", log.id));
      return;
    }
    const unitCal = log.calories / cur;
    const unitPro = (log.protein || 0) / cur;
    await updateDoc(doc(db, "health_logs", log.id), {
      count: next,
      calories: Math.round(unitCal * next),
      protein: Math.round(unitPro * next)
    });
    armUndo({ id: log.id, wasNew: false, prevCount: cur, prevCalories: log.calories, prevProtein: log.protein || 0, label: log.food });
  };

  const removeLog = async (log: HealthLog) => {
    if (!log.id) return;
    await deleteDoc(doc(db, "health_logs", log.id));
  };

  const doUndo = async () => {
    if (!undoOp) return;
    if (undoOp.wasNew) {
      await deleteDoc(doc(db, "health_logs", undoOp.id));
    } else {
      try {
        await updateDoc(doc(db, "health_logs", undoOp.id), {
          count: undoOp.prevCount, calories: undoOp.prevCalories, protein: undoOp.prevProtein
        });
      } catch { /* doc was deleted; nothing to restore */ }
    }
    setUndoOp(null);
  };

  const handleManualAdd = async () => {
    await addFood(food, Number(calories), Number(proteinInput) || 0);
    setFood(''); setCalories(''); setProteinInput('');
  };

  const fillToMax = async () => {
    const existing = dayLogs.find(l => l.food === MAX_FILL_LABEL);
    if (existing) return;
    await addDoc(collection(db, "health_logs"), {
      date: selectedDate, food: MAX_FILL_LABEL, calories: goal, protein: 0,
      type: 'food', weight: 0, count: 1, sortOrder: Date.now()
    });
  };

  const shiftDate = (days: number) => {
    const d = new Date(selectedDate + 'T00:00:00');
    d.setDate(d.getDate() + days);
    setSelectedDate(getLocalDate(d));
  };

  const todayWeight = useMemo(
    () => logs.find(l => l.date === selectedDate && l.type === 'weight'),
    [logs, selectedDate]
  );

  const logWeight = async () => {
    if (!weight) return;
    await addDoc(collection(db, "health_logs"), {
      date: selectedDate, food: 'Weight', calories: 0, protein: 0,
      weight: Number(weight), type: 'weight', sortOrder: Date.now()
    });
    setWeight('');
  };

  const weekChart = useMemo(() => {
    const labels: string[] = [];
    const totals: number[] = [];
    const goals: number[] = [];
    for (let i = 6; i >= 0; i--) {
      const d = new Date(selectedDate + 'T00:00:00');
      d.setDate(d.getDate() - i);
      const dStr = getLocalDate(d);
      labels.push(d.toLocaleDateString('en-US', { weekday: 'short' }));
      totals.push(logs.filter(l => l.date === dStr && l.type === 'food').reduce((s, l) => s + l.calories, 0));
      goals.push(getGoalForDate(dStr));
    }
    return { labels, totals, goals };
  }, [logs, selectedDate]);

  const weightChart = useMemo(() => {
    const ws = logs.filter(l => l.type === 'weight' && l.weight > 0)
      .sort((a, b) => a.date.localeCompare(b.date)).slice(-30);
    return {
      labels: ws.map(w => w.date.slice(5)),
      values: ws.map(w => w.weight)
    };
  }, [logs]);

  const handleExport = () => {
    if (logs.length === 0) return;
    const headers = ["Date", "Type", "Food", "Calories", "Protein", "Weight", "Count"];
    const rows = logs.map(log => [log.date, log.type, log.food, log.calories, log.protein || 0, log.weight || 0, log.count || 1]);
    const csv = [headers.join(","), ...rows.map(e => e.join(","))].join("\n");
    const url = URL.createObjectURL(new Blob([csv], { type: 'text/csv' }));
    const a = document.createElement('a');
    a.href = url; a.download = 'nutrigraph-export.csv'; a.click();
    URL.revokeObjectURL(url);
  };

  const pct = Math.min(100, Math.round((dailyTotal / goal) * 100));

  return (
    <div className="min-h-screen bg-[#f5f5f7] text-[#1d1d1f] font-sans pb-24">
      {/* HEADER */}
      <div className="sticky top-0 z-40 bg-[#f5f5f7]/90 backdrop-blur border-b border-gray-200">
        <div className="max-w-xl mx-auto px-4 py-3 flex items-center justify-between gap-2">
          <h1 className="text-xl font-semibold italic tracking-tight">NutriGraph<span className="text-blue-600">.</span></h1>
          <div className="flex items-center gap-1">
            <button onClick={() => shiftDate(-1)} className="w-9 h-9 rounded-full bg-white shadow-sm text-lg font-bold text-gray-600 active:scale-95">‹</button>
            <button onClick={() => setSelectedDate(getLocalDate())} className="px-2 text-center">
              <span className="block text-sm font-bold leading-tight">{fmtDate(selectedDate)}</span>
              <span className="block text-[10px] font-black uppercase tracking-widest text-gray-400">{selectedDate}</span>
            </button>
            <button onClick={() => shiftDate(1)} className="w-9 h-9 rounded-full bg-white shadow-sm text-lg font-bold text-gray-600 active:scale-95">›</button>
          </div>
        </div>
      </div>

      <div className="max-w-xl mx-auto px-4 space-y-4 mt-4">
        {/* SUMMARY */}
        <div className="bg-white rounded-[2rem] shadow-xl shadow-gray-200/50 p-6">
          <div className="flex items-end justify-between">
            <div>
              <span className="text-[10px] font-black uppercase tracking-widest text-gray-400">In-take</span>
              <div className="text-5xl font-semibold tracking-tight">
                {loaded ? dailyTotal : '…'}<span className="text-xl text-gray-400 font-normal"> /{goal}</span>
              </div>
            </div>
            <div className="text-right">
              <span className="text-[10px] font-black uppercase tracking-widest text-gray-400">Remaining</span>
              <div className={`text-3xl font-semibold ${remaining < 0 ? 'text-red-500' : 'text-green-600'}`}>{remaining}</div>
              <div className="text-[11px] font-bold text-gray-400 mt-1">
                Protein {dailyProtein}/{PROTEIN_GOAL}g · Rolling <span className={rollingSurplus >= 0 ? 'text-blue-600' : 'text-red-500'}>{rollingSurplus >= 0 ? '+' : ''}{rollingSurplus}</span>
              </div>
            </div>
          </div>
          <div className="h-2.5 bg-gray-100 rounded-full mt-4 overflow-hidden">
            <div className={`h-full rounded-full transition-all duration-500 ${remaining < 0 ? 'bg-red-500' : 'bg-blue-600'}`} style={{ width: `${pct}%` }} />
          </div>
          <button onClick={fillToMax} className="mt-4 text-[10px] font-black uppercase tracking-widest text-gray-400 hover:text-blue-600">Fill to max</button>
        </div>

        {/* QUICK ADD */}
        <div className="bg-white rounded-[2rem] shadow-xl shadow-gray-200/50 p-5">
          <span className="text-[10px] font-black uppercase tracking-widest text-gray-400">Quick add — your staples</span>
          <div className="flex flex-wrap gap-2 mt-3">
            {staples.map(s => (
              <button key={s.name} onClick={() => addFood(s.name, s.unitCal, s.unitPro)}
                className="px-4 py-2.5 rounded-full bg-gray-50 hover:bg-blue-600 hover:text-white active:scale-95 transition-all text-sm font-bold text-gray-700">
                {s.name} <span className="text-blue-600 font-black">{s.unitCal}</span>
              </button>
            ))}
            {staples.length === 0 && <span className="text-sm text-gray-400">Your most-logged foods will appear here.</span>}
          </div>
          <input value={search} onChange={e => setSearch(e.target.value)} placeholder="Search all foods…"
            className="w-full mt-4 bg-gray-50 rounded-2xl px-4 py-3 text-sm font-medium outline-none focus:ring-2 focus:ring-blue-600" />
          {searchResults.length > 0 && (
            <div className="flex flex-wrap gap-2 mt-3">
              {searchResults.map(r => (
                <button key={r.name} onClick={() => { addFood(r.name, r.calories, r.protein); setSearch(''); }}
                  className="px-4 py-2.5 rounded-full bg-blue-50 hover:bg-blue-600 hover:text-white active:scale-95 transition-all text-sm font-bold text-gray-700">
                  {r.name} <span className="text-blue-600 font-black">{r.calories}</span>
                </button>
              ))}
            </div>
          )}
          {/* MANUAL ADD */}
          <div ref={formRef} className="grid grid-cols-[1fr_84px_84px] gap-2 mt-4">
            <input value={food} onChange={e => setFood(e.target.value)} placeholder="Food name"
              className="bg-gray-50 rounded-2xl px-4 py-3 text-sm font-medium outline-none focus:ring-2 focus:ring-blue-600 min-w-0" />
            <input value={calories} onChange={e => setCalories(e.target.value)} placeholder="Kcal" inputMode="numeric" type="number"
              className="bg-gray-50 rounded-2xl px-3 py-3 text-sm font-medium outline-none focus:ring-2 focus:ring-blue-600" />
            <input value={proteinInput} onChange={e => setProteinInput(e.target.value)} placeholder="Protein" inputMode="numeric" type="number"
              className="bg-gray-50 rounded-2xl px-3 py-3 text-sm font-medium outline-none focus:ring-2 focus:ring-blue-600" />
          </div>
          <button onClick={handleManualAdd} disabled={!food.trim() || !calories}
            className="w-full mt-3 bg-blue-600 disabled:bg-gray-200 text-white rounded-2xl py-3.5 font-black text-xs uppercase tracking-widest active:scale-[0.98] transition-all">
            Add food
          </button>
        </div>

        {/* TODAY'S LOG */}
        <div className="bg-white rounded-[2rem] shadow-xl shadow-gray-200/50 p-5">
          <span className="text-[10px] font-black uppercase tracking-widest text-gray-400">Log — {fmtDate(selectedDate)}</span>
          <div className="divide-y divide-gray-50 mt-2">
            {dayLogs.map(l => (
              <div key={l.id} className="flex items-center justify-between py-3 gap-2">
                <div className="min-w-0">
                  <div className="font-bold text-sm truncate">{l.food}{(l.count || 1) > 1 && <span className="ml-2 text-[10px] font-black text-blue-600 bg-blue-50 px-2 py-0.5 rounded-full">x{l.count}</span>}</div>
                  <div className="text-[11px] font-bold text-gray-400">{l.calories} KCAL · {l.protein || 0}G PROTEIN</div>
                </div>
                <div className="flex items-center gap-1.5 shrink-0">
                  <button onClick={() => changeCount(l, -1)} className="w-8 h-8 rounded-full bg-gray-50 text-gray-600 font-bold active:scale-95">−</button>
                  <button onClick={() => changeCount(l, 1)} className="w-8 h-8 rounded-full bg-gray-50 text-gray-600 font-bold active:scale-95">+</button>
                  <button onClick={() => removeLog(l)} className="w-8 h-8 rounded-full bg-gray-50 text-gray-300 hover:text-red-500 font-bold active:scale-95">✕</button>
                </div>
              </div>
            ))}
            {loaded && dayLogs.length === 0 && <p className="py-6 text-center text-sm text-gray-400">Nothing logged yet. Quick-add above, or tell Muse.</p>}
            {!loaded && <p className="py-6 text-center text-sm text-gray-400">Loading…</p>}
          </div>
        </div>

        {/* WEIGHT */}
        <div className="bg-white rounded-[2rem] shadow-xl shadow-gray-200/50 p-5">
          <span className="text-[10px] font-black uppercase tracking-widest text-gray-400">Weight</span>
          <div className="flex items-center gap-2 mt-3">
            {todayWeight
              ? <span className="text-2xl font-semibold">{todayWeight.weight} lb <span className="text-sm text-gray-400 font-normal">logged today</span></span>
              : <>
                  <input value={weight} onChange={e => setWeight(e.target.value)} placeholder="Today's weight (lb)" inputMode="decimal" type="number"
                    className="flex-1 bg-gray-50 rounded-2xl px-4 py-3 text-sm font-medium outline-none focus:ring-2 focus:ring-blue-600 min-w-0" />
                  <button onClick={logWeight} disabled={!weight} className="bg-blue-600 disabled:bg-gray-200 text-white px-6 py-3 rounded-2xl font-black text-xs uppercase tracking-widest active:scale-95">Log</button>
                </>}
          </div>
          <p className="text-[11px] font-bold text-gray-400 mt-2">Goal 150 lb</p>
        </div>

        {/* TRENDS */}
        <button onClick={() => setShowTrends(!showTrends)} className="w-full bg-white rounded-[2rem] shadow-xl shadow-gray-200/50 p-5 text-left">
          <span className="text-[10px] font-black uppercase tracking-widest text-gray-400">Trends {showTrends ? '▾' : '▸'}</span>
        </button>
        {showTrends && (
          <div className="bg-white rounded-[2rem] shadow-xl shadow-gray-200/50 p-5 space-y-6">
            <div>
              <span className="text-[10px] font-black uppercase tracking-widest text-gray-400">Last 7 days vs goal</span>
              <div className="h-44 mt-2">
                <Bar data={{
                  labels: weekChart.labels,
                  datasets: [
                    { label: 'Calories', data: weekChart.totals, backgroundColor: '#2563eb', borderRadius: 6 },
                    { label: 'Goal', data: weekChart.goals, backgroundColor: '#e5e7eb', borderRadius: 6 }
                  ]
                }} options={{ responsive: true, maintainAspectRatio: false, plugins: { legend: { display: false } }, scales: { y: { beginAtZero: true } } }} />
              </div>
            </div>
            <div>
              <span className="text-[10px] font-black uppercase tracking-widest text-gray-400">Weight — last 30 entries</span>
              <div className="h-44 mt-2">
                <Line data={{
                  labels: weightChart.labels,
                  datasets: [{ label: 'Weight', data: weightChart.values, borderColor: '#2563eb', backgroundColor: 'rgba(37,99,235,0.08)', fill: true, tension: 0.3 }]
                }} options={{ responsive: true, maintainAspectRatio: false, plugins: { legend: { display: false } } }} />
              </div>
            </div>
          </div>
        )}

        <button onClick={handleExport} className="w-full text-center text-[10px] font-black uppercase tracking-widest text-gray-300 hover:text-blue-600 py-2">Export CSV</button>
      </div>

      {/* UNDO BAR */}
      {undoOp && (
        <div className="fixed bottom-6 left-1/2 -translate-x-1/2 z-50 bg-[#1d1d1f] text-white pl-5 pr-2 py-2 rounded-full shadow-2xl flex items-center gap-4">
          <span className="text-sm font-bold">Added {undoOp.label}</span>
          <button onClick={doUndo} className="bg-blue-600 px-4 py-2 rounded-full text-xs font-black uppercase tracking-widest active:scale-95">Undo</button>
        </div>
      )}
    </div>
  );
};

export default CalorieTracker;
