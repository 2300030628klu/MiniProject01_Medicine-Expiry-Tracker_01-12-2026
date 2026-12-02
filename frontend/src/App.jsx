import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertOctagon,
  AlertTriangle,
  Bell,
  Calendar,
  Camera,
  CameraOff,
  CheckCircle2,
  Clock,
  HeartPulse,
  Mail,
  Package,
  Phone,
  Pill,
  QrCode,
  RefreshCw,
  ScanLine,
  Search,
  Send,
  ShieldAlert,
  ShieldCheck,
  Store,
  SwitchCamera,
  Trash2,
  Upload,
  Volume2,
  VolumeX,
  X,
} from 'lucide-react';

const API_BASE = (import.meta.env.VITE_API_BASE_URL || '').replace(/\/$/, '');
const WARNING_DAYS = 60;
const REMINDER_DAYS = 30;
const CRITICAL_DAYS = 10;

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
   CHILD 1 — AI CAMERA SCANNER
   ========================================================================== */
function CameraScannerView({ onRecordSaved, onNotify, healthInfo }) {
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
    contact_email: '',
    contact_phone: '',
  });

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
   CHILD 2 — SHOPKEEPER PORTAL (FEFO INVENTORY TABLE)
   ========================================================================== */
function ShopkeeperPortalView({
  records,
  loading,
  onSendAlert,
  onDelete,
  alertingId,
  deletingId,
  onGoToScanner,
}) {
  const [search, setSearch] = useState('');
  const [statusFilter, setStatusFilter] = useState('ALL');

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

  return (
    <section className="view-section">
      <div className="section-header">
        <div>
          <span className="eyebrow">Child 2 • Pharmacy Inventory Control</span>
          <h1>Shopkeeper Portal (FEFO)</h1>
          <p className="subtitle">
            First-Expired, First-Out (FEFO) stock ledger automatically sorted by earliest expiry date
            so near-expiry batches are sold or returned before financial loss.
          </p>
        </div>
        <button type="button" className="btn btn-primary" onClick={onGoToScanner}>
          <ScanLine size={16} />
          Scan New Stock
        </button>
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
   CHILD 3 — PATIENT BOX (HOME MEDICINE CABINET CARDS)
   ========================================================================== */
function PatientBoxView({
  records,
  loading,
  onSendAlert,
  onDelete,
  alertingId,
  deletingId,
  onGoToScanner,
}) {
  const [search, setSearch] = useState('');
  const [statusFilter, setStatusFilter] = useState('ALL');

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

  return (
    <section className="view-section">
      <div className="section-header">
        <div>
          <span className="eyebrow">Child 3 • Family Safety Protection</span>
          <h1>Patient Box — Home Medicine Cabinet</h1>
          <p className="subtitle">
            Track household prescriptions and OTC tablets with clear pre-expiry and post-expiry
            safety warnings so expired tablets are never consumed.
          </p>
        </div>
        <button type="button" className="btn btn-primary" onClick={onGoToScanner}>
          <ScanLine size={16} />
          Add Medicine to Box
        </button>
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
  const [activeView, setActiveView] = useState('scanner');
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
            onClick={() => setActiveView('scanner')}
            role="button"
            tabIndex={0}
            onKeyDown={(e) => {
              if (e.key === 'Enter') setActiveView('scanner');
            }}
          >
            <div className="brand-mark">
              <Pill size={20} />
            </div>
            <div className="brand-copy">
              <span className="brand-name">MedTrack AI</span>
              <span className="brand-sub">Expiry &amp; Batch Intelligence</span>
            </div>
          </div>

          <nav className="nav-tabs" aria-label="Primary modules">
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
        {activeView === 'scanner' && (
          <CameraScannerView
            onRecordSaved={handleRecordSaved}
            onNotify={addToast}
            healthInfo={healthInfo}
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
