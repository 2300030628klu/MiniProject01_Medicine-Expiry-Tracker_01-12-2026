import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertOctagon,
  AlertTriangle,
  ArrowRight,
  Bell,
  Calendar,
  Camera,
  CameraOff,
  CheckCircle2,
  Clock,
  Copy,
  Download,
  FileSpreadsheet,
  HeartPulse,
  Home,
  Mail,
  Package,
  Phone,
  Pill,
  QrCode,
  RefreshCw,
  Save,
  ScanLine,
  Search,
  Send,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  Stethoscope,
  Store,
  SwitchCamera,
  Trash2,
  Upload,
  User,
  Volume2,
  VolumeX,
  X,
} from 'lucide-react';

const API_BASE = (import.meta.env.VITE_API_BASE_URL || '').replace(/\/$/, '');
const WARNING_DAYS = 60;
const REMINDER_DAYS = 30;
const CRITICAL_DAYS = 10;
const PROFILE_STORAGE_KEY = 'medtrack_ai_user_profile_v1';

function loadSavedProfile() {
  try {
    const raw = window.localStorage.getItem(PROFILE_STORAGE_KEY);
    if (!raw) {
      return { userName: '', pharmacyName: 'MedTrack Pharmacy', defaultEmail: '', patientAge: 30 };
    }
    const parsed = JSON.parse(raw);
    return {
      userName: String(parsed.userName || ''),
      pharmacyName: String(parsed.pharmacyName || 'MedTrack Pharmacy'),
      defaultEmail: String(parsed.defaultEmail || ''),
      patientAge: Number.isFinite(Number(parsed.patientAge)) ? Number(parsed.patientAge) : 30,
    };
  } catch {
    return { userName: '', pharmacyName: 'MedTrack Pharmacy', defaultEmail: '', patientAge: 30 };
  }
}

function downloadFefoCsv(records) {
  const headers = [
    'FEFO_Rank',
    'Status',
    'Days_Remaining',
    'Tablet_Name',
    'Batch_Number',
    'QR_or_Serial_ID',
    'Expiry_Date',
    'Alert_Email',
    'Added_At',
  ];
  const escapeCsv = (val) => {
    const s = String(val ?? '');
    if (s.includes(',') || s.includes('"') || s.includes('\n')) {
      return `"${s.replace(/"/g, '""')}"`;
    }
    return s;
  };
  const rows = records.map((r, i) =>
    [
      i + 1,
      r.status,
      r.days_remaining,
      r.tablet_name,
      r.batch_number || '',
      r.qr_or_serial_text || '',
      r.expiry_date,
      r.contact_email || '',
      r.created_at || '',
    ]
      .map(escapeCsv)
      .join(',')
  );
  const csvContent = [headers.join(','), ...rows].join('\r\n');
  const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  const today = new Date().toISOString().slice(0, 10);
  a.href = url;
  a.download = `medtrack-fefo-inventory-${today}.csv`;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}

async function parseJsonSafe(res) {
  const text = await res.text();
  if (!text) return {};
  try {
    return JSON.parse(text);
  } catch {
    return { detail: text };
  }
}

/**
 * Computes expiry status locally so manual edits update the safety banner immediately.
 */
function evaluateExpiryClient(expiryDateStr) {
  if (!expiryDateStr) {
    return {
      status: 'UNKNOWN',
      daysRemaining: null,
      message: 'Scan a tablet strip or enter an expiry date to evaluate safety.',
    };
  }
  const parts = expiryDateStr.split('-').map(Number);
  if (parts.length !== 3 || parts.some(Number.isNaN)) {
    return {
      status: 'UNKNOWN',
      daysRemaining: null,
      message: 'Enter a valid date (YYYY-MM-DD).',
    };
  }
  const expDate = new Date(parts[0], parts[1] - 1, parts[2]);
  const now = new Date();
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const diffDays = Math.round((expDate.getTime() - today.getTime()) / (1000 * 60 * 60 * 24));

  if (diffDays < 0) {
    const ago = Math.abs(diffDays);
    return {
      status: 'EXPIRED',
      daysRemaining: diffDays,
      message: `EXPIRED ${ago} ${ago === 1 ? 'day' : 'days'} ago (${expiryDateStr}). Do NOT sell or consume.`,
    };
  }
  if (diffDays <= WARNING_DAYS) {
    const isCritical = diffDays <= CRITICAL_DAYS;
    const isReminder = diffDays <= REMINDER_DAYS;
    return {
      status: 'EXPIRING_SOON',
      daysRemaining: diffDays,
      isCritical,
      isReminder,
      message:
        diffDays === 0
          ? `CRITICAL: Expires TODAY (${expiryDateStr}). Automated urgent email will be sent on save.`
          : isCritical
          ? `CRITICAL (≤${CRITICAL_DAYS} days): Expiring in ${diffDays} ${diffDays === 1 ? 'day' : 'days'} (${expiryDateStr}). Saving will automatically email the Shopkeeper / Patient Box alert!`
          : isReminder
          ? `REMINDER (≤${REMINDER_DAYS} days): Expiring in ${diffDays} ${diffDays === 1 ? 'day' : 'days'} (${expiryDateStr}). Saving will automatically send a 30-day reminder email to Shopkeeper / Patient Box!`
          : `Expiring soon in ${diffDays} ${diffDays === 1 ? 'day' : 'days'} (${expiryDateStr}). Prioritize FEFO clearance or replacement.`,
    };
  }
  return {
    status: 'SAFE',
    daysRemaining: diffDays,
    message: `Safe to use — ${diffDays} days remaining until expiry (${expiryDateStr}).`,
  };
}

/**
 * Synthesizes an unmistakable clinical 3-pulse warning beep via Web Audio API when a scanned medicine is EXPIRED.
 */
function playExpiredWarningBeep() {
  try {
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) return;
    const ctx = new AudioCtx();
    const pulses = [
      { start: 0.0, duration: 0.16, freq: 880 },
      { start: 0.22, duration: 0.16, freq: 660 },
      { start: 0.44, duration: 0.26, freq: 880 },
    ];
    pulses.forEach(({ start, duration, freq }) => {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'sawtooth';
      osc.frequency.setValueAtTime(freq, ctx.currentTime + start);
      gain.gain.setValueAtTime(0.001, ctx.currentTime + start);
      gain.gain.exponentialRampToValueAtTime(0.18, ctx.currentTime + start + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + start + duration);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(ctx.currentTime + start);
      osc.stop(ctx.currentTime + start + duration + 0.02);
    });
    window.setTimeout(() => {
      ctx.close().catch(() => {});
    }, 1000);
  } catch {
    // Browser autoplay policies may restrict audio until user gesture
  }
}

function formatDateReadable(isoDate) {
  if (!isoDate) return '—';
  const parts = isoDate.split('-').map(Number);
  if (parts.length !== 3 || parts.some(Number.isNaN)) return isoDate;
  const d = new Date(parts[0], parts[1] - 1, parts[2]);
  return d.toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
}

function formatCountdown(daysRemaining) {
  if (daysRemaining === null || daysRemaining === undefined) return '—';
  if (daysRemaining < 0) {
    const ago = Math.abs(daysRemaining);
    return `Expired ${ago}d ago`;
  }
  if (daysRemaining === 0) return 'Expires today';
  return `${daysRemaining}d left`;
}

function StatusBadge({ status, daysRemaining }) {
  if (status === 'EXPIRED') {
    return (
      <span className="status-pill status-expired">
        <AlertOctagon size={13} />
        EXPIRED {daysRemaining !== undefined ? `(${Math.abs(daysRemaining)}d ago)` : ''}
      </span>
    );
  }
  if (status === 'EXPIRING_SOON') {
    const isCritical = daysRemaining !== undefined && daysRemaining <= CRITICAL_DAYS;
    const isReminder = daysRemaining !== undefined && daysRemaining <= REMINDER_DAYS;
    return (
      <span className={`status-pill ${isCritical ? 'status-expired' : 'status-soon'}`}>
        <AlertTriangle size={13} />
        {isCritical ? 'CRITICAL ≤10d' : isReminder ? 'REMINDER ≤30d' : 'EXPIRING SOON'}{' '}
        {daysRemaining !== undefined ? `(${daysRemaining}d)` : ''}
      </span>
    );
  }
  return (
    <span className="status-pill status-safe">
      <ShieldCheck size={13} />
      SAFE {daysRemaining !== undefined ? `(${daysRemaining}d)` : ''}
    </span>
  );
}

/* ==========================================================================
   HOME DASHBOARD OVERVIEW + SAVED DEFAULT ALERT EMAIL
   ========================================================================== */
function HomeOverviewView({
  records,
  profile,
  onSaveProfile,
  onNavigate,
  onSendAlert,
  alertingId,
}) {
  const [draftProfile, setDraftProfile] = useState(profile);

  useEffect(() => {
    setDraftProfile(profile);
  }, [profile]);

  const metrics = useMemo(() => {
    const total = records.length;
    const expired = records.filter((r) => r.status === 'EXPIRED').length;
    const critical10 = records.filter(
      (r) => r.status === 'EXPIRING_SOON' && r.days_remaining <= CRITICAL_DAYS
    ).length;
    const reminder30 = records.filter(
      (r) =>
        r.status === 'EXPIRING_SOON' &&
        r.days_remaining > CRITICAL_DAYS &&
        r.days_remaining <= REMINDER_DAYS
    ).length;
    const safe = records.filter((r) => r.status === 'SAFE').length;
    const shopCount = records.filter((r) => r.role === 'shopkeeper').length;
    const patientCount = records.filter((r) => r.role === 'patient').length;
    const safetyScore = total === 0 ? 100 : Math.round(((total - expired) / total) * 100);
    const urgentPreview = records
      .filter((r) => r.status === 'EXPIRED' || r.status === 'EXPIRING_SOON')
      .slice(0, 4);
    return {
      total,
      expired,
      critical10,
      reminder30,
      safe,
      shopCount,
      patientCount,
      safetyScore,
      urgentPreview,
    };
  }, [records]);

  const handleProfileSubmit = (e) => {
    e.preventDefault();
    onSaveProfile({
      userName: draftProfile.userName.trim(),
      pharmacyName: draftProfile.pharmacyName.trim() || 'MedTrack Pharmacy',
      defaultEmail: draftProfile.defaultEmail.trim(),
      patientAge: Math.max(0, Math.min(120, Number(draftProfile.patientAge) || 30)),
    });
  };

  return (
    <section className="view-section">
      {/* Hero Banner */}
      <div className="hero-card">
        <div className="hero-copy">
          <span className="hero-pill">
            <Sparkles size={13} />
            AI-Powered Healthcare Safety Platform
          </span>
          <h1>
            {profile.userName
              ? `Welcome back, ${profile.userName}`
              : 'Smart Medicine Expiry & AI Safety Assistant'}
          </h1>
          <p>
            Scan tablet strips in seconds with Gemini Vision, prevent pharmacy losses with FEFO AI
            action plans, and protect your family with AI drug-interaction &amp; age-based dosage
            checks.
          </p>
          <div className="hero-actions">
            <button
              type="button"
              className="btn btn-primary btn-lg"
              onClick={() => onNavigate('scanner')}
            >
              <Camera size={18} />
              Scan Medicine Now
            </button>
            <button
              type="button"
              className="btn btn-ghost btn-lg"
              onClick={() => onNavigate('patient')}
            >
              <Stethoscope size={18} />
              AI Drug &amp; Age Check
            </button>
          </div>
        </div>

        <div className="hero-score-box">
          <div className="score-ring">
            <span className="score-number">{metrics.safetyScore}%</span>
            <span className="score-caption">Cabinet Safety</span>
          </div>
          <div className="hero-mini-stats">
            <div>
              <strong>{metrics.total}</strong>
              <span>Tracked</span>
            </div>
            <div>
              <strong className="text-danger">{metrics.expired}</strong>
              <span>Expired</span>
            </div>
            <div>
              <strong className="text-warn">{metrics.critical10 + metrics.reminder30}</strong>
              <span>≤30d Due</span>
            </div>
          </div>
        </div>
      </div>

      {/* Role Portal Quick-Entry Cards */}
      <div className="overview-two-col">
        <div className="card portal-feature-card">
          <div className="portal-card-top">
            <div className="portal-icon shop-icon">
              <Store size={22} />
            </div>
            <span className="portal-count-badge">{metrics.shopCount} Batches</span>
          </div>
          <h2>For Pharmacy Owners — Shopkeeper Portal</h2>
          <p>
            First-Expired, First-Out (FEFO) inventory table with an{' '}
            <strong>AI FEFO Action Plan</strong>, auto-drafted{' '}
            <strong>Supplier Return Emails</strong>, and one-click <strong>CSV Export</strong>.
          </p>
          <button
            type="button"
            className="btn btn-shopkeeper"
            onClick={() => onNavigate('shopkeeper')}
          >
            Open Shopkeeper Portal
            <ArrowRight size={16} />
          </button>
        </div>

        <div className="card portal-feature-card">
          <div className="portal-card-top">
            <div className="portal-icon patient-icon">
              <HeartPulse size={22} />
            </div>
            <span className="portal-count-badge">{metrics.patientCount} Medicines</span>
          </div>
          <h2>For Families — Patient Box</h2>
          <p>
            Home medicine cabinet with pre- and post-expiry warnings plus an{' '}
            <strong>AI Drug-Interaction Checker</strong> and{' '}
            <strong>Age-Based Dosage Guide</strong> tailored to age {profile.patientAge}.
          </p>
          <button
            type="button"
            className="btn btn-patient"
            onClick={() => onNavigate('patient')}
          >
            Open Patient Box
            <ArrowRight size={16} />
          </button>
        </div>
      </div>

      {/* Saved Profile / Default Alert Email + Urgent Watchlist */}
      <div className="overview-two-col">
        <form className="card profile-card" onSubmit={handleProfileSubmit}>
          <div className="card-header">
            <div className="card-title-group">
              <User size={18} className="icon-teal" />
              <h2>Saved Profile &amp; Default Alert Email</h2>
            </div>
            {profile.defaultEmail && <span className="confidence-chip">Auto-Fill Active</span>}
          </div>
          <div className="profile-form-body">
            <p className="profile-hint">
              Save your default alert email once — MedTrack AI will automatically pre-fill it every
              time you scan a medicine!
            </p>
            <div className="form-grid compact-grid">
              <label className="field">
                <span>Your Name</span>
                <div className="input-with-icon">
                  <User size={15} />
                  <input
                    type="text"
                    placeholder="e.g., Saniya"
                    value={draftProfile.userName}
                    onChange={(e) => setDraftProfile({ ...draftProfile, userName: e.target.value })}
                  />
                </div>
              </label>

              <label className="field">
                <span>Default Patient Age (Years)</span>
                <div className="input-with-icon">
                  <Stethoscope size={15} />
                  <input
                    type="number"
                    min="0"
                    max="120"
                    value={draftProfile.patientAge}
                    onChange={(e) =>
                      setDraftProfile({ ...draftProfile, patientAge: e.target.value })
                    }
                  />
                </div>
              </label>

              <label className="field full-width">
                <span>Default Alert Email (Auto-fills Scanner)</span>
                <div className="input-with-icon">
                  <Mail size={15} />
                  <input
                    type="email"
                    placeholder="your_email@gmail.com"
                    value={draftProfile.defaultEmail}
                    onChange={(e) =>
                      setDraftProfile({ ...draftProfile, defaultEmail: e.target.value })
                    }
                  />
                </div>
              </label>

              <label className="field full-width">
                <span>Pharmacy Name (Used in Supplier Return Emails)</span>
                <div className="input-with-icon">
                  <Store size={15} />
                  <input
                    type="text"
                    placeholder="MedTrack Pharmacy"
                    value={draftProfile.pharmacyName}
                    onChange={(e) =>
                      setDraftProfile({ ...draftProfile, pharmacyName: e.target.value })
                    }
                  />
                </div>
              </label>
            </div>
            <div className="profile-save-row">
              <button type="submit" className="btn btn-primary">
                <Save size={15} />
                Save Default Profile
              </button>
            </div>
          </div>
        </form>

        <div className="card watchlist-card">
          <div className="card-header">
            <div className="card-title-group">
              <Bell size={18} className="icon-teal" />
              <h2>Priority Expiry Watchlist</h2>
            </div>
            <span className="text-muted" style={{ fontSize: '0.78rem' }}>
              Earliest First (FEFO)
            </span>
          </div>
          <div className="watchlist-body">
            {metrics.urgentPreview.length === 0 ? (
              <div className="drawer-empty" style={{ padding: '2rem 1rem' }}>
                <CheckCircle2 size={30} className="icon-safe" />
                <h3>Everything Looks Safe!</h3>
                <p>No expired or near-expiry medicines detected right now.</p>
              </div>
            ) : (
              metrics.urgentPreview.map((rec) => (
                <div key={rec.id} className="watchlist-row">
                  <div className="watchlist-info">
                    <div className="watchlist-top-line">
                      <strong>{rec.tablet_name}</strong>
                      <span className="portal-tag">
                        {rec.role === 'shopkeeper' ? 'Shopkeeper' : 'Patient'}
                      </span>
                    </div>
                    <div className="watchlist-sub-line">
                      <StatusBadge status={rec.status} daysRemaining={rec.days_remaining} />
                      <span className="mono">{formatDateReadable(rec.expiry_date)}</span>
                    </div>
                  </div>
                  <button
                    type="button"
                    className="btn btn-alert btn-xs"
                    disabled={alertingId === rec.id}
                    onClick={() => onSendAlert(rec)}
                  >
                    <Send size={12} />
                    {alertingId === rec.id ? '...' : 'Alert'}
                  </button>
                </div>
              ))
            )}
          </div>
        </div>
      </div>
    </section>
  );
}

/* ==========================================================================
   CHILD 1 — AI CAMERA SCANNER
   ========================================================================== */
function CameraScannerView({ onRecordSaved, onNotify, healthInfo, defaultEmail }) {
  const videoRef = useRef(null);
  const canvasRef = useRef(null);
  const fileInputRef = useRef(null);
  const streamRef = useRef(null);

  const [cameraActive, setCameraActive] = useState(false);
  const [facingMode, setFacingMode] = useState('environment');
  const [cameraError, setCameraError] = useState('');
  const [previewUrl, setPreviewUrl] = useState('');
  const [scanning, setScanning] = useState(false);
  const [savingRole, setSavingRole] = useState(null);
  const [soundEnabled, setSoundEnabled] = useState(true);
  const [scanMeta, setScanMeta] = useState(null);
  const [scanError, setScanError] = useState('');
  const [dragOver, setDragOver] = useState(false);

  const [form, setForm] = useState({
    tablet_name: '',
    batch_number: '',
    qr_or_serial_text: '',
    expiry_date: '',
    contact_email: defaultEmail || '',
    contact_phone: '',
  });

  useEffect(() => {
    if (defaultEmail) {
      setForm((prev) => (prev.contact_email ? prev : { ...prev, contact_email: defaultEmail }));
    }
  }, [defaultEmail]);

  const stopCamera = useCallback(() => {
    if (streamRef.current) {
      streamRef.current.getTracks().forEach((track) => track.stop());
      streamRef.current = null;
    }
    if (videoRef.current) {
      videoRef.current.srcObject = null;
    }
    setCameraActive(false);
  }, []);

  const startCamera = useCallback(
    async (requestedFacing = facingMode) => {
      setCameraError('');
      stopCamera();

      if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
        setCameraError(
          'Live camera API (getUserMedia) is unavailable in this browser or non-HTTPS context. Use the File Upload fallback below.'
        );
        return;
      }

      try {
        let stream;
        try {
          stream = await navigator.mediaDevices.getUserMedia({
            video: {
              facingMode: { ideal: requestedFacing },
              width: { ideal: 1280 },
              height: { ideal: 720 },
            },
            audio: false,
          });
        } catch {
          // Fallback for desktop webcams that reject facingMode constraints
          stream = await navigator.mediaDevices.getUserMedia({ video: true, audio: false });
        }

        streamRef.current = stream;
        setCameraActive(true);
        if (videoRef.current) {
          videoRef.current.srcObject = stream;
          await videoRef.current.play().catch(() => {});
        }
      } catch (err) {
        setCameraError(
          `Camera access denied or unavailable (${err?.message || 'permission error'}). You can upload a tablet photo instead.`
        );
      }
    },
    [facingMode, stopCamera]
  );

  useEffect(() => {
    return () => {
      stopCamera();
    };
  }, [stopCamera]);

  useEffect(() => {
    return () => {
      if (previewUrl) URL.revokeObjectURL(previewUrl);
    };
  }, [previewUrl]);

  const handleToggleFacing = () => {
    const next = facingMode === 'environment' ? 'user' : 'environment';
    setFacingMode(next);
    if (cameraActive) {
      startCamera(next);
    }
  };

  const scanImageBlob = async (blob, filename = 'medicine-capture.jpg') => {
    setScanning(true);
    setScanMeta(null);
    setScanError('');

    try {
      const formData = new FormData();
      formData.append('file', blob, filename);

      const res = await fetch(`${API_BASE}/api/scan`, {
        method: 'POST',
        body: formData,
      });

      const data = await parseJsonSafe(res);
      if (!res.ok) {
        throw new Error(data.detail || `Scan failed (HTTP ${res.status})`);
      }

      setForm((prev) => ({
        ...prev,
        tablet_name: data.tablet_name || prev.tablet_name,
        batch_number: data.batch_number || '',
        qr_or_serial_text: data.qr_or_serial_text || '',
        expiry_date: data.expiry_date || '',
      }));

      setScanMeta({
        raw_expiry_text: data.raw_expiry_text,
        confidence: data.confidence,
        extraction_notes: data.extraction_notes,
        status: data.status,
      });

      if (data.status === 'EXPIRED') {
        if (soundEnabled) playExpiredWarningBeep();
        onNotify('error', `EXPIRED MEDICINE DETECTED: ${data.tablet_name || 'Scanned packet'} — Do NOT sell or consume!`);
      } else if (data.status === 'EXPIRING_SOON') {
        onNotify('warning', `Expiring soon (${data.days_remaining} days left): ${data.tablet_name || 'Scanned packet'}`);
      } else if (data.status === 'SAFE') {
        onNotify('success', `Scan complete: ${data.tablet_name || 'Medicine'} is SAFE (${data.days_remaining} days left).`);
      } else {
        onNotify('warning', 'Scan extracted fields, but expiry date could not be read. Please enter it manually.');
      }
    } catch (err) {
      const msg =
        err?.message === 'Failed to fetch'
          ? 'Cannot reach FastAPI backend on port 8000. Make sure uvicorn is running in Terminal 1.'
          : err.message || 'Unable to scan medicine image.';
      setScanError(msg);
      onNotify('error', msg);
    } finally {
      setScanning(false);
    }
  };

  const handleCaptureAndScan = () => {
    const video = videoRef.current;
    const canvas = canvasRef.current;
    if (!video || !canvas || !cameraActive) {
      onNotify('warning', 'Start the live camera first or upload a photo.');
      return;
    }

    const width = video.videoWidth || 1280;
    const height = video.videoHeight || 720;
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d');
    ctx.drawImage(video, 0, 0, width, height);

    canvas.toBlob(
      (blob) => {
        if (!blob) {
          onNotify('error', 'Failed to capture image frame from webcam.');
          return;
        }
        if (previewUrl) URL.revokeObjectURL(previewUrl);
        setPreviewUrl(URL.createObjectURL(blob));
        scanImageBlob(blob, 'camera-capture.jpg');
      },
      'image/jpeg',
      0.92
    );
  };

  const handleFileSelected = (file) => {
    if (!file) return;
    if (!file.type.startsWith('image/')) {
      onNotify('error', 'Please choose an image file (JPG, PNG, WebP).');
      return;
    }
    if (previewUrl) URL.revokeObjectURL(previewUrl);
    setPreviewUrl(URL.createObjectURL(file));
    scanImageBlob(file, file.name);
  };

  const handleSave = async (targetRole) => {
    if (!form.tablet_name.trim()) {
      onNotify('warning', 'Please enter or scan a Tablet Name before saving.');
      return;
    }
    if (!form.expiry_date) {
      onNotify('warning', 'Please enter or scan an Expiry Date before saving.');
      return;
    }

    setSavingRole(targetRole);
    try {
      const res = await fetch(`${API_BASE}/api/records`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          role: targetRole,
          tablet_name: form.tablet_name.trim(),
          batch_number: form.batch_number.trim(),
          qr_or_serial_text: form.qr_or_serial_text.trim(),
          expiry_date: form.expiry_date,
          contact_email: form.contact_email.trim(),
          contact_phone: form.contact_phone.trim(),
          auto_alert: true,
        }),
      });

      const data = await parseJsonSafe(res);
      if (!res.ok) {
        throw new Error(data.detail || `Failed to save medicine record (HTTP ${res.status}).`);
      }

      const portalName = targetRole === 'shopkeeper' ? 'Shopkeeper Portal' : 'Patient Box';
      if (data.auto_alert_message) {
        onNotify(
          data.auto_alert_sent ? 'success' : 'warning',
          `Saved "${data.tablet_name}" to ${portalName} — ${data.auto_alert_message}`
        );
      } else {
        onNotify('success', `Saved "${data.tablet_name}" to ${portalName}.`);
      }
      onRecordSaved(targetRole);

      // Clear scanned medicine details while keeping contact email/phone convenient for batch scanning
      setForm((prev) => ({
        ...prev,
        tablet_name: '',
        batch_number: '',
        qr_or_serial_text: '',
        expiry_date: '',
      }));
      setScanMeta(null);
    } catch (err) {
      onNotify('error', err.message || 'Could not save medicine record.');
    } finally {
      setSavingRole(null);
    }
  };

  const liveEval = useMemo(() => evaluateExpiryClient(form.expiry_date), [form.expiry_date]);

  return (
    <section className="view-section">
      <div className="section-header">
        <div>
          <h1>AI Camera Scanner</h1>
          <p className="subtitle">
            Point your webcam or phone rear camera at any tablet strip or medicine box to extract
            Batch/Manufacturing codes, Serial IDs, and Expiry Dates automatically.
          </p>
        </div>
        <div className="header-actions">
          <button
            type="button"
            className={`btn btn-ghost ${soundEnabled ? '' : 'muted-btn'}`}
            onClick={() => setSoundEnabled((prev) => !prev)}
            title="Toggle expired audio alarm"
          >
            {soundEnabled ? <Volume2 size={16} /> : <VolumeX size={16} />}
            {soundEnabled ? 'Alarm Sound On' : 'Alarm Muted'}
          </button>
        </div>
      </div>

      {!healthInfo && (
        <div className="info-callout callout-danger">
          <AlertOctagon size={18} />
          <div>
            <strong>FastAPI Backend Offline:</strong> Start the backend server in Terminal 1 (
            <code>uvicorn main:app --reload --port 8000</code> inside <code>backend/</code>) so AI
            scanning and saving work.
          </div>
        </div>
      )}

      {healthInfo && !healthInfo.integrations?.gemini_vision && (
        <div className="info-callout callout-warn">
          <AlertTriangle size={18} />
          <div>
            <strong>Gemini Vision API Key Not Set:</strong> Create <code>backend/.env</code> from{' '}
            <code>backend/.env.example</code>, add your <code>GEMINI_API_KEY</code>, and restart
            uvicorn to auto-fill medicine details from photos.
          </div>
        </div>
      )}

      <div className="scanner-grid">
        {/* Left Column: Live Camera + Upload Fallback */}
        <div className="card scanner-card">
          <div className="card-header">
            <div className="card-title-group">
              <Camera size={18} className="icon-teal" />
              <h2>Live Camera &amp; Image Capture</h2>
            </div>
            <div className="camera-controls-inline">
              {cameraActive ? (
                <>
                  <button
                    type="button"
                    className="btn btn-ghost btn-sm"
                    onClick={handleToggleFacing}
                    title="Switch Front / Rear Camera"
                  >
                    <SwitchCamera size={15} />
                    Flip
                  </button>
                  <button
                    type="button"
                    className="btn btn-danger-outline btn-sm"
                    onClick={stopCamera}
                  >
                    <CameraOff size={15} />
                    Stop
                  </button>
                </>
              ) : (
                <button
                  type="button"
                  className="btn btn-primary btn-sm"
                  onClick={() => startCamera(facingMode)}
                >
                  <Camera size={15} />
                  Start Camera
                </button>
              )}
            </div>
          </div>

          <div className="viewport-shell">
            <video
              ref={videoRef}
              autoPlay
              playsInline
              muted
              className={`camera-video ${cameraActive ? 'active' : 'hidden'}`}
            />
            <canvas ref={canvasRef} className="hidden" />

            {!cameraActive && previewUrl && (
              <img src={previewUrl} alt="Captured medicine preview" className="preview-image" />
            )}

            {!cameraActive && !previewUrl && (
              <div className="camera-placeholder">
                <div className="camera-icon-ring">
                  <ScanLine size={34} />
                </div>
                <h3>Camera Ready</h3>
                <p>
                  Click <strong>Start Camera</strong> to stream your webcam or phone rear lens, or
                  upload a packet photo below.
                </p>
              </div>
            )}

            {cameraActive && (
              <div className="scan-reticle" aria-hidden="true">
                <span className="corner tl" />
                <span className="corner tr" />
                <span className="corner bl" />
                <span className="corner br" />
                <div className="reticle-label">Align EXP date &amp; Batch No. inside frame</div>
              </div>
            )}

            {scanning && (
              <div className="scanning-overlay">
                <RefreshCw size={28} className="spin" />
                <span>Analyzing tablet packet with Gemini Vision AI...</span>
              </div>
            )}
          </div>

          {cameraError && (
            <div className="inline-error">
              <AlertTriangle size={15} />
              <span>{cameraError}</span>
            </div>
          )}

          <div className="capture-action-row">
            <button
              type="button"
              className="btn btn-primary btn-lg btn-block"
              onClick={handleCaptureAndScan}
              disabled={!cameraActive || scanning}
            >
              <ScanLine size={18} />
              {scanning ? 'Scanning with Gemini Vision...' : 'Capture & Scan'}
            </button>
          </div>

          {/* File Upload Fallback */}
          <div
            className={`upload-dropzone ${dragOver ? 'drag-over' : ''}`}
            onDragOver={(e) => {
              e.preventDefault();
              setDragOver(true);
            }}
            onDragLeave={() => setDragOver(false)}
            onDrop={(e) => {
              e.preventDefault();
              setDragOver(false);
              const file = e.dataTransfer.files?.[0];
              if (file) handleFileSelected(file);
            }}
            onClick={() => fileInputRef.current?.click()}
            role="button"
            tabIndex={0}
            onKeyDown={(e) => {
              if (e.key === 'Enter' || e.key === ' ') fileInputRef.current?.click();
            }}
          >
            <input
              ref={fileInputRef}
              type="file"
              accept="image/*"
              capture="environment"
              className="hidden"
              onChange={(e) => {
                const file = e.target.files?.[0];
                if (file) handleFileSelected(file);
                e.target.value = '';
              }}
            />
            <Upload size={20} className="icon-teal" />
            <div>
              <strong>File Upload Fallback</strong>
              <span>Drop a tablet strip photo here or click to browse (JPG, PNG, WebP)</span>
            </div>
          </div>
        </div>

        {/* Right Column: Safety Banner + Extracted Details + Save to Portal */}
        <div className="card details-card">
          <div className="card-header">
            <div className="card-title-group">
              <Pill size={18} className="icon-teal" />
              <h2>Extracted Medicine Details</h2>
            </div>
            {scanMeta?.confidence && (
              <span className="confidence-chip">AI Confidence: {scanMeta.confidence}</span>
            )}
          </div>

          {/* Color-coded Safety Banner */}
          <div className={`safety-banner banner-${liveEval.status.toLowerCase()}`}>
            <div className="banner-icon">
              {liveEval.status === 'EXPIRED' && <AlertOctagon size={24} />}
              {liveEval.status === 'EXPIRING_SOON' && <AlertTriangle size={24} />}
              {liveEval.status === 'SAFE' && <CheckCircle2 size={24} />}
              {liveEval.status === 'UNKNOWN' && <Clock size={24} />}
            </div>
            <div className="banner-copy">
              <div className="banner-title">
                {liveEval.status === 'EXPIRED' && 'DANGER — MEDICINE EXPIRED (AUTO-EMAIL ON SAVE)'}
                {liveEval.status === 'EXPIRING_SOON' &&
                  (liveEval.isCritical
                    ? 'CRITICAL — EXPIRING WITHIN 10 DAYS (AUTO-EMAIL ON SAVE)'
                    : liveEval.isReminder
                    ? 'REMINDER — EXPIRING WITHIN 30 DAYS (AUTO-REMINDER EMAIL ON SAVE)'
                    : 'WARNING — EXPIRING WITHIN 60 DAYS')}
                {liveEval.status === 'SAFE' && 'SAFE — VALID SHELF LIFE'}
                {liveEval.status === 'UNKNOWN' && 'AWAITING SCAN OR EXPIRY DATE'}
              </div>
              <p>{liveEval.message}</p>
            </div>
            {liveEval.status === 'EXPIRED' && (
              <button
                type="button"
                className="btn btn-beep"
                onClick={playExpiredWarningBeep}
                title="Replay expired audio warning beep"
              >
                <Volume2 size={15} />
                Beep
              </button>
            )}
          </div>

          {scanError && (
            <div className="inline-error">
              <AlertOctagon size={16} />
              <span>{scanError}</span>
            </div>
          )}

          {scanMeta?.extraction_notes && (
            <div className="ai-note">
              <strong>Vision Note:</strong> {scanMeta.extraction_notes}
              {scanMeta.raw_expiry_text ? ` (Printed text: "${scanMeta.raw_expiry_text}")` : ''}
            </div>
          )}

          <div className="form-grid">
            <label className="field full-width">
              <span>Tablet / Medicine Name *</span>
              <div className="input-with-icon">
                <Pill size={15} />
                <input
                  type="text"
                  placeholder="e.g., Dolo 650mg Paracetamol"
                  value={form.tablet_name}
                  onChange={(e) => setForm({ ...form, tablet_name: e.target.value })}
                />
              </div>
            </label>

            <label className="field">
              <span>Batch / Manufacturing Code</span>
              <div className="input-with-icon">
                <Package size={15} />
                <input
                  type="text"
                  className="mono"
                  placeholder="e.g., B.No. DL24089"
                  value={form.batch_number}
                  onChange={(e) => setForm({ ...form, batch_number: e.target.value })}
                />
              </div>
            </label>

            <label className="field">
              <span>Expiry Date *</span>
              <div className="input-with-icon">
                <Calendar size={15} />
                <input
                  type="date"
                  className="mono"
                  value={form.expiry_date}
                  onChange={(e) => setForm({ ...form, expiry_date: e.target.value })}
                />
              </div>
            </label>

            <label className="field full-width">
              <span>QR / Serial ID / Barcode Text</span>
              <div className="input-with-icon">
                <QrCode size={15} />
                <input
                  type="text"
                  className="mono"
                  placeholder="e.g., GTIN-8901234567890 / SN-44102"
                  value={form.qr_or_serial_text}
                  onChange={(e) => setForm({ ...form, qr_or_serial_text: e.target.value })}
                />
              </div>
            </label>

            <div className="form-divider full-width">
              <span>Alert Contact Email (Automated Gmail Expiry Alerts)</span>
            </div>

            <label className="field full-width">
              <span>Contact Email</span>
              <div className="input-with-icon">
                <Mail size={15} />
                <input
                  type="email"
                  placeholder="your_email@gmail.com"
                  value={form.contact_email}
                  onChange={(e) => setForm({ ...form, contact_email: e.target.value })}
                />
              </div>
            </label>
          </div>

          <div className="save-portal-actions">
            <button
              type="button"
              className="btn btn-shopkeeper"
              disabled={Boolean(savingRole)}
              onClick={() => handleSave('shopkeeper')}
            >
              <Store size={17} />
              {savingRole === 'shopkeeper' ? 'Saving...' : 'Save to Shopkeeper Portal'}
            </button>
            <button
              type="button"
              className="btn btn-patient"
              disabled={Boolean(savingRole)}
              onClick={() => handleSave('patient')}
            >
              <HeartPulse size={17} />
              {savingRole === 'patient' ? 'Saving...' : 'Save to Patient Box'}
            </button>
          </div>
        </div>
      </div>
    </section>
  );
}

/* ==========================================================================
   CHILD 2 — SHOPKEEPER PORTAL (FEFO TABLE + AI ACTION PLAN + SUPPLIER EMAIL + CSV)
   ========================================================================== */
function ShopkeeperPortalView({
  records,
  loading,
  onSendAlert,
  onDelete,
  alertingId,
  deletingId,
  onGoToScanner,
  onNotify,
  profile,
}) {
  const [search, setSearch] = useState('');
  const [statusFilter, setStatusFilter] = useState('ALL');
  const [fefoPlan, setFefoPlan] = useState(null);
  const [loadingPlan, setLoadingPlan] = useState(false);
  const [supplierEmail, setSupplierEmail] = useState('');
  const [emailSubject, setEmailSubject] = useState('');
  const [emailBody, setEmailBody] = useState('');
  const [sendingSupplier, setSendingSupplier] = useState(false);

  const shopRecords = useMemo(
    () => records.filter((r) => r.role === 'shopkeeper'),
    [records]
  );

  const stats = useMemo(() => {
    const expired = shopRecords.filter((r) => r.status === 'EXPIRED').length;
    const soon = shopRecords.filter((r) => r.status === 'EXPIRING_SOON').length;
    const safe = shopRecords.filter((r) => r.status === 'SAFE').length;
    return { total: shopRecords.length, expired, soon, safe };
  }, [shopRecords]);

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return shopRecords.filter((r) => {
      if (statusFilter !== 'ALL' && r.status !== statusFilter) return false;
      if (!q) return true;
      return (
        r.tablet_name.toLowerCase().includes(q) ||
        (r.batch_number || '').toLowerCase().includes(q) ||
        (r.qr_or_serial_text || '').toLowerCase().includes(q) ||
        (r.contact_email || '').toLowerCase().includes(q)
      );
    });
  }, [shopRecords, search, statusFilter]);

  const handleGenerateFefoPlan = async () => {
    if (shopRecords.length === 0) {
      onNotify('warning', 'Add at least one medicine to Shopkeeper Portal to generate an AI FEFO plan.');
      return;
    }
    setLoadingPlan(true);
    try {
      const org = encodeURIComponent(profile?.pharmacyName || 'MedTrack Pharmacy');
      const res = await fetch(`${API_BASE}/api/ai/shopkeeper-fefo-plan?pharmacy_name=${org}`, {
        method: 'POST',
      });
      const data = await parseJsonSafe(res);
      if (!res.ok) throw new Error(data.detail || 'Could not generate AI FEFO plan.');
      setFefoPlan(data);
      setEmailSubject(data.supplier_return_email?.subject || '');
      setEmailBody(data.supplier_return_email?.body || '');
      if (!supplierEmail && profile?.defaultEmail) {
        setSupplierEmail(profile.defaultEmail);
      }
      onNotify('success', 'AI FEFO Action Plan & Supplier Return Email generated!');
    } catch (err) {
      onNotify('error', err.message || 'Failed to generate AI FEFO plan.');
    } finally {
      setLoadingPlan(false);
    }
  };

  const handleCopyDraft = async () => {
    try {
      await navigator.clipboard.writeText(`Subject: ${emailSubject}\n\n${emailBody}`);
      onNotify('success', 'Supplier return email copied to clipboard!');
    } catch {
      onNotify('warning', 'Could not access clipboard — please select and copy the text manually.');
    }
  };

  const handleSendSupplierEmail = async () => {
    if (!supplierEmail.trim()) {
      onNotify('warning', 'Enter a supplier/distributor email address first.');
      return;
    }
    setSendingSupplier(true);
    try {
      const res = await fetch(`${API_BASE}/api/ai/send-supplier-email`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          supplier_email: supplierEmail.trim(),
          subject: emailSubject.trim(),
          body: emailBody.trim(),
        }),
      });
      const data = await parseJsonSafe(res);
      if (!res.ok) throw new Error(data.detail || 'Could not send supplier email.');
      onNotify(data.sent ? 'success' : 'error', data.detail || 'Supplier email request finished.');
    } catch (err) {
      onNotify('error', err.message || 'Failed to send supplier return email.');
    } finally {
      setSendingSupplier(false);
    }
  };

  const handleExportCsv = () => {
    if (shopRecords.length === 0) {
      onNotify('warning', 'No shopkeeper stock to export yet.');
      return;
    }
    downloadFefoCsv(shopRecords);
    onNotify('success', `Exported ${shopRecords.length} FEFO batch(es) to CSV!`);
  };

  return (
    <section className="view-section">
      <div className="section-header">
        <div>
          <h1>Shopkeeper Portal (FEFO)</h1>
          <p className="subtitle">
            First-Expired, First-Out (FEFO) stock ledger with AI loss-prevention insights,
            auto-drafted supplier return emails, and CSV export.
          </p>
        </div>
        <div className="header-actions-group">
          <button
            type="button"
            className="btn btn-ai"
            disabled={loadingPlan}
            onClick={handleGenerateFefoPlan}
          >
            <Sparkles size={16} />
            {loadingPlan ? 'Analyzing Inventory...' : 'AI FEFO Action Plan'}
          </button>
          <button
            type="button"
            className="btn btn-ghost"
            onClick={handleExportCsv}
            disabled={shopRecords.length === 0}
          >
            <Download size={16} />
            Export CSV
          </button>
          <button type="button" className="btn btn-primary" onClick={onGoToScanner}>
            <ScanLine size={16} />
            Scan New Stock
          </button>
        </div>
      </div>

      {/* KPI Strip */}
      <div className="kpi-grid">
        <div className="kpi-card">
          <span className="kpi-label">Total Stock Batches</span>
          <strong className="kpi-value">{stats.total}</strong>
        </div>
        <div className="kpi-card kpi-expired">
          <span className="kpi-label">Expired (Quarantine)</span>
          <strong className="kpi-value">{stats.expired}</strong>
        </div>
        <div className="kpi-card kpi-soon">
          <span className="kpi-label">Expiring ≤ 60 Days</span>
          <strong className="kpi-value">{stats.soon}</strong>
        </div>
        <div className="kpi-card kpi-safe">
          <span className="kpi-label">Safe Inventory</span>
          <strong className="kpi-value">{stats.safe}</strong>
        </div>
      </div>

      {/* AI FEFO Action Plan + Auto-Drafted Supplier Return Email */}
      {fefoPlan && (
        <div className="card ai-panel">
          <div className="card-header ai-panel-header">
            <div className="card-title-group">
              <Sparkles size={18} className="icon-teal" />
              <h2>AI FEFO Action Plan &amp; Supplier Return Draft</h2>
            </div>
            <button
              type="button"
              className="icon-btn"
              onClick={() => setFefoPlan(null)}
              aria-label="Close AI FEFO Plan"
            >
              <X size={16} />
            </button>
          </div>

          <div className="ai-panel-body">
            <div className="ai-summary-box">
              <strong>Executive Summary:</strong> {fefoPlan.executive_summary}
            </div>

            {fefoPlan.action_items?.length > 0 && (
              <div className="ai-action-grid">
                {fefoPlan.action_items.map((item, idx) => (
                  <div
                    key={`${item.tablet_name}-${idx}`}
                    className={`ai-action-card prio-${item.priority.toLowerCase()}`}
                  >
                    <div className="ai-action-top">
                      <span className={`prio-pill prio-pill-${item.priority.toLowerCase()}`}>
                        {item.priority.replace(/_/g, ' ')}
                      </span>
                      {item.suggested_discount && (
                        <span className="discount-tag">{item.suggested_discount}</span>
                      )}
                    </div>
                    <h4>{item.tablet_name}</h4>
                    <div className="mono ai-action-meta">
                      Batch: {item.batch_number || '—'} • Exp: {item.expiry_date}
                    </div>
                    <p>{item.suggested_action}</p>
                  </div>
                ))}
              </div>
            )}

            <div className="supplier-email-box">
              <div className="supplier-email-header">
                <div className="card-title-group">
                  <Mail size={16} className="icon-teal" />
                  <h3>Auto-Drafted Supplier Return / Credit-Note Email</h3>
                </div>
                <button type="button" className="btn btn-ghost btn-sm" onClick={handleCopyDraft}>
                  <Copy size={14} />
                  Copy Draft
                </button>
              </div>

              <div className="form-grid compact-grid">
                <label className="field">
                  <span>Supplier / Distributor Email</span>
                  <div className="input-with-icon">
                    <Mail size={15} />
                    <input
                      type="email"
                      placeholder="returns@distributor.com"
                      value={supplierEmail}
                      onChange={(e) => setSupplierEmail(e.target.value)}
                    />
                  </div>
                </label>

                <label className="field">
                  <span>Email Subject</span>
                  <div className="input-with-icon">
                    <FileSpreadsheet size={15} />
                    <input
                      type="text"
                      value={emailSubject}
                      onChange={(e) => setEmailSubject(e.target.value)}
                    />
                  </div>
                </label>

                <label className="field full-width">
                  <span>Email Message (Editable before sending)</span>
                  <textarea
                    className="ai-textarea"
                    rows={7}
                    value={emailBody}
                    onChange={(e) => setEmailBody(e.target.value)}
                  />
                </label>
              </div>

              <div className="supplier-send-row">
                <button
                  type="button"
                  className="btn btn-shopkeeper"
                  style={{ flex: 'none' }}
                  disabled={sendingSupplier}
                  onClick={handleSendSupplierEmail}
                >
                  <Send size={15} />
                  {sendingSupplier ? 'Sending Email...' : 'Send Return Email via Brevo / Gmail'}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {(stats.expired > 0 || stats.soon > 0) && (
        <div className={`info-callout ${stats.expired > 0 ? 'callout-danger' : 'callout-warn'}`}>
          <ShieldAlert size={18} />
          <div>
            <strong>FEFO Action Required:</strong>{' '}
            {stats.expired > 0
              ? `${stats.expired} expired batch(es) must be removed from shelves immediately. `
              : ''}
            {stats.soon > 0
              ? `${stats.soon} batch(es) expire within 60 days — move to front-of-shelf clearance or initiate supplier return.`
              : ''}
          </div>
        </div>
      )}

      {/* Filter Toolbar */}
      <div className="toolbar-row">
        <div className="search-box">
          <Search size={16} />
          <input
            type="text"
            placeholder="Search by tablet name, batch number, serial ID, or email..."
            value={search}
            onChange={(e) => setSearch(e.target.value)}
          />
        </div>
        <div className="filter-pills">
          {[
            { id: 'ALL', label: `All (${stats.total})` },
            { id: 'EXPIRED', label: `Expired (${stats.expired})` },
            { id: 'EXPIRING_SOON', label: `≤60d (${stats.soon})` },
            { id: 'SAFE', label: `Safe (${stats.safe})` },
          ].map((tab) => (
            <button
              key={tab.id}
              type="button"
              className={`filter-pill ${statusFilter === tab.id ? 'active' : ''}`}
              onClick={() => setStatusFilter(tab.id)}
            >
              {tab.label}
            </button>
          ))}
        </div>
      </div>

      {/* FEFO Table */}
      <div className="card table-card">
        {loading ? (
          <div className="empty-state">
            <RefreshCw size={24} className="spin icon-teal" />
            <p>Loading FEFO pharmacy inventory...</p>
          </div>
        ) : filtered.length === 0 ? (
          <div className="empty-state">
            <Store size={32} className="icon-muted" />
            <h3>No Shopkeeper Stock Matches</h3>
            <p>
              {shopRecords.length === 0
                ? 'Scan a medicine strip in the AI Camera Scanner and click "Save to Shopkeeper Portal".'
                : 'Try adjusting your search or expiry status filter.'}
            </p>
          </div>
        ) : (
          <div className="table-scroll">
            <table className="fefo-table">
              <thead>
                <tr>
                  <th>FEFO</th>
                  <th>Status</th>
                  <th>Tablet Name</th>
                  <th>Batch / Mfg Code</th>
                  <th>QR / Serial ID</th>
                  <th>Expiry Date</th>
                  <th>Alert Contact</th>
                  <th className="align-right">Actions</th>
                </tr>
              </thead>
              <tbody>
                {filtered.map((rec, idx) => (
                  <tr key={rec.id} className={`row-${rec.status.toLowerCase()}`}>
                    <td className="mono fefo-rank">#{idx + 1}</td>
                    <td>
                      <StatusBadge status={rec.status} daysRemaining={rec.days_remaining} />
                    </td>
                    <td>
                      <div className="med-name-cell">{rec.tablet_name}</div>
                      <div className="med-sub-cell">
                        {rec.status === 'EXPIRED'
                          ? 'Quarantine / Return immediately'
                          : rec.status === 'EXPIRING_SOON'
                          ? 'Prioritize FEFO sale or distributor return'
                          : 'Normal shelf stock'}
                      </div>
                    </td>
                    <td>
                      <span className="code-chip">{rec.batch_number || '—'}</span>
                    </td>
                    <td>
                      <span className="code-chip subtle">{rec.qr_or_serial_text || '—'}</span>
                    </td>
                    <td>
                      <div className="mono expiry-cell">{formatDateReadable(rec.expiry_date)}</div>
                      <div className="countdown-sub">{formatCountdown(rec.days_remaining)}</div>
                    </td>
                    <td>
                      <div className="contact-stack">
                        {rec.contact_email ? (
                          <span>
                            <Mail size={12} /> {rec.contact_email}
                          </span>
                        ) : null}
                        {rec.contact_phone ? (
                          <span>
                            <Phone size={12} /> {rec.contact_phone}
                          </span>
                        ) : null}
                        {!rec.contact_email && !rec.contact_phone && (
                          <span className="text-muted">No contact saved</span>
                        )}
                      </div>
                    </td>
                    <td className="align-right">
                      <div className="row-actions">
                        <button
                          type="button"
                          className="btn btn-alert btn-sm"
                          disabled={alertingId === rec.id}
                          onClick={() => onSendAlert(rec)}
                          title="Send Gmail SMTP & Twilio WhatsApp/SMS Alert"
                        >
                          <Send size={14} />
                          {alertingId === rec.id ? 'Sending...' : 'Send Alert'}
                        </button>
                        <button
                          type="button"
                          className="btn btn-danger-outline btn-sm"
                          disabled={deletingId === rec.id}
                          onClick={() => onDelete(rec)}
                          title="Delete record"
                        >
                          <Trash2 size={14} />
                          Delete
                        </button>
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </section>
  );
}

/* ==========================================================================
   CHILD 3 — PATIENT BOX (HOME CABINET + AI DRUG INTERACTION & AGE DOSAGE CHECKER)
   ========================================================================== */
function PatientBoxView({
  records,
  loading,
  onSendAlert,
  onDelete,
  alertingId,
  deletingId,
  onGoToScanner,
  onNotify,
  profile,
}) {
  const [search, setSearch] = useState('');
  const [statusFilter, setStatusFilter] = useState('ALL');
  const [patientAge, setPatientAge] = useState(profile?.patientAge ?? 30);
  const [safetyReport, setSafetyReport] = useState(null);
  const [checkingSafety, setCheckingSafety] = useState(false);

  useEffect(() => {
    if (profile?.patientAge !== undefined && profile?.patientAge !== null) {
      setPatientAge(profile.patientAge);
    }
  }, [profile?.patientAge]);

  const patientRecords = useMemo(
    () => records.filter((r) => r.role === 'patient'),
    [records]
  );

  const stats = useMemo(() => {
    const expired = patientRecords.filter((r) => r.status === 'EXPIRED').length;
    const soon = patientRecords.filter((r) => r.status === 'EXPIRING_SOON').length;
    const safe = patientRecords.filter((r) => r.status === 'SAFE').length;
    return { total: patientRecords.length, expired, soon, safe };
  }, [patientRecords]);

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return patientRecords.filter((r) => {
      if (statusFilter !== 'ALL' && r.status !== statusFilter) return false;
      if (!q) return true;
      return (
        r.tablet_name.toLowerCase().includes(q) ||
        (r.batch_number || '').toLowerCase().includes(q) ||
        (r.qr_or_serial_text || '').toLowerCase().includes(q)
      );
    });
  }, [patientRecords, search, statusFilter]);

  const handleRunSafetyCheck = async () => {
    const numericAge = Number(patientAge);
    if (Number.isNaN(numericAge) || numericAge < 0 || numericAge > 120) {
      onNotify('warning', 'Please enter a valid patient age between 0 and 120.');
      return;
    }
    if (patientRecords.length === 0) {
      onNotify('warning', 'Add at least one medicine to Patient Box before running AI safety check.');
      return;
    }

    setCheckingSafety(true);
    try {
      const res = await fetch(`${API_BASE}/api/ai/patient-safety`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          patient_age: numericAge,
          patient_name: profile?.userName || '',
        }),
      });
      const data = await parseJsonSafe(res);
      if (!res.ok) throw new Error(data.detail || 'AI safety check failed.');
      setSafetyReport(data);
      onNotify(
        data.overall_risk === 'HIGH' ? 'warning' : 'success',
        `AI Safety & Age Dosage Check complete for age ${numericAge} (${data.overall_risk} risk).`
      );
    } catch (err) {
      onNotify('error', err.message || 'Could not complete AI drug-interaction check.');
    } finally {
      setCheckingSafety(false);
    }
  };

  return (
    <section className="view-section">
      <div className="section-header">
        <div>
          <h1>Patient Box — Home Medicine Cabinet</h1>
          <p className="subtitle">
            Track household tablets with expiry safety alerts, AI drug-interaction screening, and
            age-appropriate dosage guidance.
          </p>
        </div>
        <button type="button" className="btn btn-primary" onClick={onGoToScanner}>
          <ScanLine size={16} />
          Add Medicine to Box
        </button>
      </div>

      {/* AI Drug-Interaction & Age-Based Dosage Checker Panel */}
      <div className="card ai-panel">
        <div className="card-header ai-panel-header">
          <div className="card-title-group">
            <Stethoscope size={18} className="icon-teal" />
            <h2>AI Drug-Interaction Checker &amp; Age-Based Dosage Guide</h2>
          </div>
          <span className="confidence-chip">Powered by Gemini AI</span>
        </div>

        <div className="ai-panel-body">
          <div className="age-checker-bar">
            <div className="age-input-group">
              <label htmlFor="patient-age-input">
                <strong>Patient Age (Years):</strong>
              </label>
              <input
                id="patient-age-input"
                type="number"
                min="0"
                max="120"
                className="age-number-input"
                value={patientAge}
                onChange={(e) => setPatientAge(e.target.value)}
              />
              <div className="age-presets">
                {[
                  { label: 'Child (8)', val: 8 },
                  { label: 'Teen (15)', val: 15 },
                  { label: 'Adult (30)', val: 30 },
                  { label: 'Senior (70)', val: 70 },
                ].map((preset) => (
                  <button
                    key={preset.val}
                    type="button"
                    className={`filter-pill ${Number(patientAge) === preset.val ? 'active' : ''}`}
                    onClick={() => setPatientAge(preset.val)}
                  >
                    {preset.label}
                  </button>
                ))}
              </div>
            </div>

            <button
              type="button"
              className="btn btn-ai"
              disabled={checkingSafety || patientRecords.length === 0}
              onClick={handleRunSafetyCheck}
            >
              <Sparkles size={16} />
              {checkingSafety
                ? 'Checking Interactions & Doses...'
                : 'Run AI Interaction & Age Dosage Check'}
            </button>
          </div>

          {safetyReport && (
            <div className="safety-report-results">
              <div className={`safety-banner banner-risk-${safetyReport.overall_risk.toLowerCase()}`}>
                <div className="banner-icon">
                  {safetyReport.overall_risk === 'HIGH' && <AlertOctagon size={22} />}
                  {safetyReport.overall_risk === 'MODERATE' && <AlertTriangle size={22} />}
                  {safetyReport.overall_risk === 'LOW' && <CheckCircle2 size={22} />}
                </div>
                <div className="banner-copy">
                  <div className="banner-title">
                    OVERALL RISK: {safetyReport.overall_risk} • {safetyReport.age_group} (
                    {safetyReport.medicines_analyzed} medicines checked)
                  </div>
                  <p>{safetyReport.summary}</p>
                </div>
              </div>

              {safetyReport.duplicate_ingredients?.length > 0 && (
                <div className="info-callout callout-danger">
                  <AlertOctagon size={18} />
                  <div>
                    <strong>Duplicate Active Ingredients Detected:</strong>{' '}
                    {safetyReport.duplicate_ingredients.join(' • ')}
                  </div>
                </div>
              )}

              {/* Drug-Drug Interactions */}
              <div className="ai-sub-section">
                <h3>Drug-Drug Interactions ({safetyReport.interactions?.length || 0})</h3>
                {!safetyReport.interactions || safetyReport.interactions.length === 0 ? (
                  <div className="interaction-clear">
                    <ShieldCheck size={16} />
                    <span>No significant drug-drug interactions detected between saved medicines.</span>
                  </div>
                ) : (
                  <div className="interaction-list">
                    {safetyReport.interactions.map((inter, idx) => (
                      <div
                        key={`${inter.medicine_a}-${inter.medicine_b}-${idx}`}
                        className={`interaction-card sev-${inter.severity.toLowerCase()}`}
                      >
                        <div className="interaction-top">
                          <strong>
                            {inter.medicine_a} ↔ {inter.medicine_b}
                          </strong>
                          <span className={`sev-pill sev-pill-${inter.severity.toLowerCase()}`}>
                            {inter.severity} SEVERITY
                          </span>
                        </div>
                        <p className="interaction-exp">{inter.explanation}</p>
                        <p className="interaction-rec">
                          <strong>Recommendation:</strong> {inter.recommendation}
                        </p>
                      </div>
                    ))}
                  </div>
                )}
              </div>

              {/* Age-Based Dosage Guide */}
              {safetyReport.age_dosage_guide?.length > 0 && (
                <div className="ai-sub-section">
                  <h3>Age-Based Dosage &amp; Suitability Guide ({safetyReport.age_group})</h3>
                  <div className="dosage-grid">
                    {safetyReport.age_dosage_guide.map((dose, idx) => (
                      <div
                        key={`${dose.tablet_name}-${idx}`}
                        className={`dosage-card suit-${dose.age_suitability.toLowerCase()}`}
                      >
                        <div className="dosage-top">
                          <h4>{dose.tablet_name}</h4>
                          <span className={`suit-pill suit-pill-${dose.age_suitability.toLowerCase()}`}>
                            {dose.age_suitability}
                          </span>
                        </div>
                        <div className="dosage-rows">
                          <div>
                            <span className="dosage-label">Typical Dose ({safetyReport.age_group}):</span>
                            <p>{dose.typical_dose_guidance}</p>
                          </div>
                          <div>
                            <span className="dosage-label">Timing &amp; Food:</span>
                            <p>{dose.timing_and_food}</p>
                          </div>
                          <div>
                            <span className="dosage-label">Daily Limit Note:</span>
                            <p>{dose.max_daily_note}</p>
                          </div>
                          {dose.special_warning && (
                            <div className="dosage-warning">
                              <AlertTriangle size={14} />
                              <span>{dose.special_warning}</span>
                            </div>
                          )}
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              )}

              <p className="clinical-disclaimer">{safetyReport.disclaimer}</p>
            </div>
          )}
        </div>
      </div>

      {stats.expired > 0 && (
        <div className="patient-emergency-banner">
          <AlertOctagon size={24} />
          <div>
            <strong>DO NOT CONSUME EXPIRED TABLETS:</strong> You have{' '}
            <strong>{stats.expired}</strong> expired medicine{stats.expired > 1 ? 's' : ''} in your
            home cabinet. Discard safely and consult a pharmacist before taking any dose.
          </div>
        </div>
      )}

      {stats.expired === 0 && stats.soon > 0 && (
        <div className="info-callout callout-warn">
          <AlertTriangle size={18} />
          <div>
            <strong>Refill Reminder:</strong> {stats.soon} medicine{stats.soon > 1 ? 's' : ''} in
            your home box will expire within 60 days. Plan replacements early.
          </div>
        </div>
      )}

      <div className="toolbar-row">
        <div className="search-box">
          <Search size={16} />
          <input
            type="text"
            placeholder="Search your home cabinet by medicine or batch..."
            value={search}
            onChange={(e) => setSearch(e.target.value)}
          />
        </div>
        <div className="filter-pills">
          {[
            { id: 'ALL', label: `All (${stats.total})` },
            { id: 'EXPIRED', label: `Expired (${stats.expired})` },
            { id: 'EXPIRING_SOON', label: `Expiring Soon (${stats.soon})` },
            { id: 'SAFE', label: `Safe (${stats.safe})` },
          ].map((tab) => (
            <button
              key={tab.id}
              type="button"
              className={`filter-pill ${statusFilter === tab.id ? 'active' : ''}`}
              onClick={() => setStatusFilter(tab.id)}
            >
              {tab.label}
            </button>
          ))}
        </div>
      </div>

      {loading ? (
        <div className="card empty-state">
          <RefreshCw size={24} className="spin icon-teal" />
          <p>Loading your home medicine cabinet...</p>
        </div>
      ) : filtered.length === 0 ? (
        <div className="card empty-state">
          <HeartPulse size={34} className="icon-muted" />
          <h3>Your Patient Box is Empty</h3>
          <p>
            {patientRecords.length === 0
              ? 'Use the AI Camera Scanner to scan a tablet strip and save it to your Patient Box.'
              : 'No home medicines match the current search or filter.'}
          </p>
        </div>
      ) : (
        <div className="patient-cards-grid">
          {filtered.map((rec) => (
            <article key={rec.id} className={`cabinet-card cabinet-${rec.status.toLowerCase()}`}>
              <div className="cabinet-card-stripe">
                <StatusBadge status={rec.status} daysRemaining={rec.days_remaining} />
                <span className="mono cabinet-countdown">{formatCountdown(rec.days_remaining)}</span>
              </div>

              <div className="cabinet-card-body">
                <h3 className="cabinet-title">{rec.tablet_name}</h3>

                <div className={`cabinet-advice advice-${rec.status.toLowerCase()}`}>
                  {rec.status === 'EXPIRED' && (
                    <>
                      <AlertOctagon size={16} />
                      <span>
                        <strong>DO NOT CONSUME.</strong> Expired on {formatDateReadable(rec.expiry_date)}.
                        Dispose of safely immediately.
                      </span>
                    </>
                  )}
                  {rec.status === 'EXPIRING_SOON' && (
                    <>
                      <AlertTriangle size={16} />
                      <span>
                        <strong>Expiring Soon.</strong> Check dosage dates and arrange a fresh
                        replacement before {formatDateReadable(rec.expiry_date)}.
                      </span>
                    </>
                  )}
                  {rec.status === 'SAFE' && (
                    <>
                      <ShieldCheck size={16} />
                      <span>
                        <strong>Safe in cabinet.</strong> Valid until {formatDateReadable(rec.expiry_date)} (
                        {rec.days_remaining} days left).
                      </span>
                    </>
                  )}
                </div>

                <dl className="cabinet-meta">
                  <div>
                    <dt>Expiry Date</dt>
                    <dd className="mono">{formatDateReadable(rec.expiry_date)}</dd>
                  </div>
                  <div>
                    <dt>Batch / Mfg Code</dt>
                    <dd className="mono">{rec.batch_number || 'Not recorded'}</dd>
                  </div>
                  <div>
                    <dt>QR / Serial ID</dt>
                    <dd className="mono">{rec.qr_or_serial_text || 'Not recorded'}</dd>
                  </div>
                  <div>
                    <dt>Alert Contact</dt>
                    <dd>
                      {rec.contact_email || rec.contact_phone
                        ? [rec.contact_email, rec.contact_phone].filter(Boolean).join(' • ')
                        : 'No contact saved'}
                    </dd>
                  </div>
                </dl>
              </div>

              <div className="cabinet-card-footer">
                <button
                  type="button"
                  className="btn btn-alert btn-sm"
                  disabled={alertingId === rec.id}
                  onClick={() => onSendAlert(rec)}
                >
                  <Send size={14} />
                  {alertingId === rec.id ? 'Sending...' : 'Send Email Alert'}
                </button>
                <button
                  type="button"
                  className="btn btn-danger-outline btn-sm"
                  disabled={deletingId === rec.id}
                  onClick={() => onDelete(rec)}
                >
                  <Trash2 size={14} />
                  Delete
                </button>
              </div>
            </article>
          ))}
        </div>
      )}
    </section>
  );
}

/* ==========================================================================
   LIVE ALERTS DRAWER
   ========================================================================== */
function AlertsDrawer({
  open,
  onClose,
  urgentRecords,
  onSendAlert,
  onRunDailyCheck,
  onRunReminderCheck,
  onRunCriticalCheck,
  runningDaily,
  alertingId,
  onNavigatePortal,
}) {
  if (!open) return null;
  const criticalCount = urgentRecords.filter((r) => r.days_remaining <= CRITICAL_DAYS).length;
  const reminderCount = urgentRecords.filter((r) => r.days_remaining <= REMINDER_DAYS).length;

  return (
    <div className="drawer-backdrop" onClick={onClose}>
      <aside className="alerts-drawer" onClick={(e) => e.stopPropagation()}>
        <div className="drawer-header">
          <div className="drawer-title">
            <Bell size={18} className="icon-teal" />
            <h2>Live Expiry Alerts ({urgentRecords.length})</h2>
          </div>
          <button type="button" className="icon-btn" onClick={onClose} aria-label="Close alerts">
            <X size={18} />
          </button>
        </div>

        <div className="drawer-toolbar">
          <p>
            Auto-emails fire for <strong>≤{REMINDER_DAYS}-day reminders</strong> and{' '}
            <strong>≤{CRITICAL_DAYS}-day critical</strong> tablets in both{' '}
            <strong>Shopkeeper</strong> and <strong>Patient Box</strong>.
          </p>
          <div style={{ display: 'flex', flexDirection: 'column', gap: '0.5rem' }}>
            <button
              type="button"
              className="btn btn-beep btn-sm btn-block"
              disabled={runningDaily || criticalCount === 0}
              onClick={onRunCriticalCheck}
            >
              <AlertTriangle size={14} />
              {runningDaily
                ? 'Sending Emails...'
                : `Send Critical (≤10 Days) Emails (${criticalCount})`}
            </button>
            <button
              type="button"
              className="btn btn-alert btn-sm btn-block"
              disabled={runningDaily || reminderCount === 0}
              onClick={onRunReminderCheck}
            >
              <Mail size={14} />
              {runningDaily
                ? 'Sending Emails...'
                : `Send Reminder (≤30 Days) Emails (${reminderCount})`}
            </button>
            <button
              type="button"
              className="btn btn-primary btn-sm btn-block"
              disabled={runningDaily || urgentRecords.length === 0}
              onClick={onRunDailyCheck}
            >
              <Send size={14} />
              {runningDaily ? 'Dispatching Alerts...' : 'Trigger Full 60-Day Alert Sweep'}
            </button>
          </div>
        </div>

        <div className="drawer-list">
          {urgentRecords.length === 0 ? (
            <div className="drawer-empty">
              <CheckCircle2 size={32} className="icon-safe" />
              <h3>All Clear!</h3>
              <p>No medicines are expired or expiring within 60 days.</p>
            </div>
          ) : (
            urgentRecords.map((rec) => (
              <div key={rec.id} className={`alert-item alert-item-${rec.status.toLowerCase()}`}>
                <div className="alert-item-top">
                  <StatusBadge status={rec.status} daysRemaining={rec.days_remaining} />
                  <span className="portal-tag">
                    {rec.role === 'shopkeeper' ? 'Shopkeeper' : 'Patient Box'}
                  </span>
                </div>
                <h4>{rec.tablet_name}</h4>
                <div className="alert-item-meta mono">
                  Batch: {rec.batch_number || '—'} • Exp: {rec.expiry_date}
                </div>
                <div className="alert-item-actions">
                  <button
                    type="button"
                    className="btn btn-alert btn-xs"
                    disabled={alertingId === rec.id}
                    onClick={() => onSendAlert(rec)}
                  >
                    <Send size={12} />
                    {alertingId === rec.id ? 'Sending...' : 'Send Alert'}
                  </button>
                  <button
                    type="button"
                    className="btn btn-ghost btn-xs"
                    onClick={() => {
                      onNavigatePortal(rec.role === 'shopkeeper' ? 'shopkeeper' : 'patient');
                      onClose();
                    }}
                  >
                    Open Portal
                  </button>
                </div>
              </div>
            ))
          )}
        </div>
      </aside>
    </div>
  );
}

/* ==========================================================================
   ROOT APPLICATION SHELL
   ========================================================================== */
export default function App() {
  const [activeView, setActiveView] = useState('overview');
  const [profile, setProfile] = useState(() => loadSavedProfile());
  const [records, setRecords] = useState([]);
  const [loading, setLoading] = useState(true);
  const [healthInfo, setHealthInfo] = useState(null);
  const [alertsOpen, setAlertsOpen] = useState(false);
  const [alertingId, setAlertingId] = useState(null);
  const [deletingId, setDeletingId] = useState(null);
  const [runningDaily, setRunningDaily] = useState(false);
  const [toasts, setToasts] = useState([]);

  const addToast = useCallback((type, message) => {
    const id = `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    setToasts((prev) => [...prev.slice(-3), { id, type, message }]);
    window.setTimeout(() => {
      setToasts((prev) => prev.filter((t) => t.id !== id));
    }, 5500);
  }, []);

  const handleSaveProfile = useCallback(
    (nextProfile) => {
      setProfile(nextProfile);
      try {
        window.localStorage.setItem(PROFILE_STORAGE_KEY, JSON.stringify(nextProfile));
      } catch {
        // Ignore storage quota restrictions
      }
      addToast(
        'success',
        `Saved profile preferences${
          nextProfile.defaultEmail ? ` — Scanner will auto-fill ${nextProfile.defaultEmail}` : ''
        }.`
      );
    },
    [addToast]
  );

  const fetchRecords = useCallback(async () => {
    try {
      const res = await fetch(`${API_BASE}/api/records`);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      setRecords(Array.isArray(data) ? data : []);
    } catch {
      addToast('error', 'Could not reach MedTrack AI FastAPI backend. Ensure uvicorn is running on port 8000.');
    } finally {
      setLoading(false);
    }
  }, [addToast]);

  const fetchHealth = useCallback(async () => {
    try {
      const res = await fetch(`${API_BASE}/api/health`);
      if (res.ok) {
        setHealthInfo(await res.json());
      }
    } catch {
      setHealthInfo(null);
    }
  }, []);

  useEffect(() => {
    fetchRecords();
    fetchHealth();
  }, [fetchRecords, fetchHealth]);

  const urgentRecords = useMemo(
    () => records.filter((r) => r.status === 'EXPIRED' || r.status === 'EXPIRING_SOON'),
    [records]
  );

  const expiredCount = useMemo(
    () => records.filter((r) => r.status === 'EXPIRED').length,
    [records]
  );

  const handleSendAlert = async (record) => {
    setAlertingId(record.id);
    try {
      const res = await fetch(`${API_BASE}/api/send-alert/${record.id}`, {
        method: 'POST',
      });
      const data = await parseJsonSafe(res);
      if (!res.ok) {
        throw new Error(data.detail || 'Alert request failed.');
      }

      addToast(
        data.any_sent ? 'success' : 'error',
        data.message || 'Alert could not be sent.'
      );
    } catch (err) {
      addToast('error', err.message || 'Failed to send alert.');
    } finally {
      setAlertingId(null);
    }
  };

  const handleDeleteRecord = async (record) => {
    setDeletingId(record.id);
    try {
      const res = await fetch(`${API_BASE}/api/records/${record.id}`, {
        method: 'DELETE',
      });
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        throw new Error(data.detail || 'Delete failed.');
      }
      setRecords((prev) => prev.filter((item) => item.id !== record.id));
      addToast('success', `Removed "${record.tablet_name}" from tracking.`);
    } catch (err) {
      addToast('error', err.message || 'Could not delete record.');
    } finally {
      setDeletingId(null);
    }
  };

  const handleRunDailyCheck = async () => {
    setRunningDaily(true);
    try {
      const res = await fetch(`${API_BASE}/api/alerts/run-daily-check`, {
        method: 'POST',
      });
      const data = await parseJsonSafe(res);
      if (!res.ok) throw new Error(data.detail || 'Daily alert check failed.');
      addToast(
        data.alerts_dispatched > 0 ? 'success' : 'warning',
        `Daily sweep checked ${data.total_records} records: ${data.eligible_alerts} eligible, ${data.alerts_dispatched} alert(s) dispatched.`
      );
    } catch (err) {
      addToast('error', err.message || 'Could not execute daily alert sweep.');
    } finally {
      setRunningDaily(false);
    }
  };

  const handleRunReminderCheck = async () => {
    setRunningDaily(true);
    try {
      const res = await fetch(`${API_BASE}/api/alerts/run-reminder-check`, {
        method: 'POST',
      });
      const data = await parseJsonSafe(res);
      if (!res.ok) throw new Error(data.detail || '30-day reminder check failed.');
      addToast(
        data.alerts_dispatched > 0 ? 'success' : 'warning',
        `30-day reminder sweep: ${data.alerts_dispatched}/${data.eligible_alerts} reminder email(s) sent across Shopkeeper & Patient Box.`
      );
    } catch (err) {
      addToast('error', err.message || 'Could not execute ≤30-day reminder sweep.');
    } finally {
      setRunningDaily(false);
    }
  };

  const handleRunCriticalCheck = async () => {
    setRunningDaily(true);
    try {
      const res = await fetch(`${API_BASE}/api/alerts/run-critical-check`, {
        method: 'POST',
      });
      const data = await parseJsonSafe(res);
      if (!res.ok) throw new Error(data.detail || 'Critical alert check failed.');
      addToast(
        data.alerts_dispatched > 0 ? 'success' : 'warning',
        `Critical ≤10-day sweep: ${data.alerts_dispatched}/${data.eligible_alerts} email(s) sent across Shopkeeper & Patient Box.`
      );
    } catch (err) {
      addToast('error', err.message || 'Could not execute ≤10-day critical alert sweep.');
    } finally {
      setRunningDaily(false);
    }
  };

  const handleRecordSaved = (targetRole) => {
    fetchRecords();
    setActiveView(targetRole === 'shopkeeper' ? 'shopkeeper' : 'patient');
  };

  return (
    <div className="app-shell">
      {/* Top Navigation Bar */}
      <header className="top-nav">
        <div className="nav-inner">
          <div
            className="brand"
            onClick={() => setActiveView('overview')}
            role="button"
            tabIndex={0}
            onKeyDown={(e) => {
              if (e.key === 'Enter') setActiveView('overview');
            }}
          >
            <div className="brand-mark">
              <Pill size={20} />
            </div>
            <div className="brand-copy">
              <span className="brand-name">MedTrack AI</span>
              <span className="brand-sub">Expiry &amp; Clinical Intelligence</span>
            </div>
          </div>

          <nav className="nav-tabs" aria-label="Primary modules">
            <button
              type="button"
              className={`nav-tab ${activeView === 'overview' ? 'active' : ''}`}
              onClick={() => setActiveView('overview')}
            >
              <Home size={16} />
              <span>Overview</span>
            </button>
            <button
              type="button"
              className={`nav-tab ${activeView === 'scanner' ? 'active' : ''}`}
              onClick={() => setActiveView('scanner')}
            >
              <Camera size={16} />
              <span>AI Camera Scanner</span>
            </button>
            <button
              type="button"
              className={`nav-tab ${activeView === 'shopkeeper' ? 'active' : ''}`}
              onClick={() => setActiveView('shopkeeper')}
            >
              <Store size={16} />
              <span>Shopkeeper Portal</span>
            </button>
            <button
              type="button"
              className={`nav-tab ${activeView === 'patient' ? 'active' : ''}`}
              onClick={() => setActiveView('patient')}
            >
              <HeartPulse size={16} />
              <span>Patient Box</span>
            </button>
          </nav>

          <div className="nav-right">
            <button
              type="button"
              className={`alerts-trigger ${urgentRecords.length > 0 ? 'has-alerts' : ''} ${
                expiredCount > 0 ? 'has-expired' : ''
              }`}
              onClick={() => setAlertsOpen(true)}
              aria-label={`Open live alerts (${urgentRecords.length})`}
            >
              <Bell size={17} />
              <span>Alerts</span>
              <span className="alerts-badge">{urgentRecords.length}</span>
            </button>
          </div>
        </div>
      </header>

      {/* Main View Content */}
      <main className="main-container">
        {activeView === 'overview' && (
          <HomeOverviewView
            records={records}
            profile={profile}
            onSaveProfile={handleSaveProfile}
            onNavigate={setActiveView}
            onSendAlert={handleSendAlert}
            alertingId={alertingId}
          />
        )}
        {activeView === 'scanner' && (
          <CameraScannerView
            onRecordSaved={handleRecordSaved}
            onNotify={addToast}
            healthInfo={healthInfo}
            defaultEmail={profile.defaultEmail}
          />
        )}
        {activeView === 'shopkeeper' && (
          <ShopkeeperPortalView
            records={records}
            loading={loading}
            onSendAlert={handleSendAlert}
            onDelete={handleDeleteRecord}
            alertingId={alertingId}
            deletingId={deletingId}
            onGoToScanner={() => setActiveView('scanner')}
            onNotify={addToast}
            profile={profile}
          />
        )}
        {activeView === 'patient' && (
          <PatientBoxView
            records={records}
            loading={loading}
            onSendAlert={handleSendAlert}
            onDelete={handleDeleteRecord}
            alertingId={alertingId}
            deletingId={deletingId}
            onGoToScanner={() => setActiveView('scanner')}
            onNotify={addToast}
            profile={profile}
          />
        )}
      </main>

      {/* System Status Footer */}
      <footer className="app-footer">
        <div className="footer-inner">
          <span>MedTrack AI • 3-Tier Medical Expiry &amp; Manufacturing Code Tracking</span>
          <div className="footer-status">
            <span className={`status-dot ${healthInfo ? 'online' : 'offline'}`} />
            <span>
              {healthInfo
                ? `API Connected • DB: ${
                    healthInfo.database_mode === 'supabase'
                      ? 'Supabase PostgreSQL'
                      : 'Local SQLite Fallback'
                  } • Scheduler: ${healthInfo.scheduler?.schedule || 'Daily'}`
                : 'Backend Offline'}
            </span>
          </div>
        </div>
      </footer>

      {/* Live Alerts Drawer */}
      <AlertsDrawer
        open={alertsOpen}
        onClose={() => setAlertsOpen(false)}
        urgentRecords={urgentRecords}
        onSendAlert={handleSendAlert}
        onRunDailyCheck={handleRunDailyCheck}
        onRunReminderCheck={handleRunReminderCheck}
        onRunCriticalCheck={handleRunCriticalCheck}
        runningDaily={runningDaily}
        alertingId={alertingId}
        onNavigatePortal={setActiveView}
      />

      {/* Toast Notifications */}
      <div className="toast-stack" aria-live="polite">
        {toasts.map((toast) => (
          <div key={toast.id} className={`toast toast-${toast.type}`}>
            <span>{toast.message}</span>
            <button
              type="button"
              className="toast-close"
              onClick={() => setToasts((prev) => prev.filter((t) => t.id !== toast.id))}
              aria-label="Dismiss notification"
            >
              <X size={14} />
            </button>
          </div>
        ))}
      </div>
    </div>
  );
}
