/**
 * ScannerEngine - 웹 바코드 스캔 추상화 모듈
 * 
 * 특징:
 * 1. Html5-Qrcode + BarcodeDetector 하이브리드 엔진 적용
 *    (기기/브라우저가 BarcodeDetector 지원 시 하드웨어 가속, 미지원 시 소프트웨어 디코더 fallback)
 * 2. 잘못된 번호 인식(Ghost read) 방지: EAN-13 체크디지트 사전 필터링
 * 3. 동일 바코드 반복 인식 방지: 쿨다운(cooldownMs, 기본 1500ms) 디바운싱
 * 4. 문자열 타입 엄격 보존: 앞자리 0 누락 방지
 */

let EngineUtils = null;
if (typeof Utils !== 'undefined') {
  EngineUtils = Utils;
} else if (typeof require !== 'undefined') {
  EngineUtils = require('./utils.js').Utils;
}

class ScannerEngine {
  constructor(options = {}) {
    this.targetElementId = options.targetElementId || 'scanner-reader';
    this.fps = options.fps || 10;
    this.qrbox = options.qrbox || { width: 260, height: 160 };
    this.cooldownMs = options.cooldownMs || 1500;
    this.validateCheckDigit = options.validateCheckDigit !== false; // 기본 true
    this.directVideoDetect = Boolean(options.directVideoDetect);
    this.preferredZoom = (typeof options.preferredZoom === 'number' && options.preferredZoom >= 1)
      ? options.preferredZoom
      : (this.directVideoDetect ? 1.0 : 1.5);
    this.onScanSuccess = options.onScanSuccess || (() => {});
    this.onScanError = options.onScanError || (() => {});
    
    this.html5QrCode = null;
    this.nativeDetector = null;
    this.directStream = null;
    this.directVideoEl = null;
    this.directTimer = null;
    this.directBusy = false;
    this.isScanning = false;
    this.lastScannedCode = null;
    this.lastScannedTimestamp = 0;
    this.lastCameraDiagnostics = null;
  }

  /**
   * 브라우저 환경 및 카메라, 네이티브 BarcodeDetector 지원 상태 진단
   */
  static async diagnoseEnvironment() {
    const report = {
      isHttps: (typeof location !== 'undefined') ? (location.protocol === 'https:' || location.hostname === 'localhost' || location.hostname === '127.0.0.1') : false,
      hasMediaDevices: !!(typeof navigator !== 'undefined' && navigator.mediaDevices && navigator.mediaDevices.getUserMedia),
      hasBarcodeDetector: (typeof window !== 'undefined' && 'BarcodeDetector' in window),
      supportedFormats: [],
      cameraCount: 0,
      cameras: []
    };

    if (report.hasBarcodeDetector) {
      try {
        report.supportedFormats = await window.BarcodeDetector.getSupportedFormats();
      } catch (e) {
        console.warn('BarcodeDetector 포맷 조회 실패:', e);
      }
    }

    if (report.hasMediaDevices) {
      try {
        const devices = await navigator.mediaDevices.enumerateDevices();
        const videoInputs = devices.filter(d => d.kind === 'videoinput');
        report.cameraCount = videoInputs.length;
        report.cameras = videoInputs.map(v => ({ id: v.deviceId, label: v.label || 'Camera' }));
      } catch (e) {
        console.warn('카메라 장치 목록 조회 실패:', e);
      }
    }

    return report;
  }

  /**
   * 스캔 시작
   */
  async start() {
    if (this.isScanning) return;

    if (this.directVideoDetect) {
      return this.startDirectVideo_();
    }

    if (typeof Html5Qrcode === 'undefined') {
      throw new Error('Html5Qrcode 라이브러리가 로드되지 않았습니다.');
    }

    this.html5QrCode = new Html5Qrcode(this.targetElementId);

    const baseConfig = {
      fps: this.fps,
      qrbox: this.qrbox,
      experimentalFeatures: {
        useBarCodeDetectorIfSupported: true // BarcodeDetector 하이브리드 엔진 활성화
      }
    };

    if (typeof Html5QrcodeSupportedFormats !== 'undefined') {
      baseConfig.formatsToSupport = [
        Html5QrcodeSupportedFormats.EAN_13,
        Html5QrcodeSupportedFormats.EAN_8,
        Html5QrcodeSupportedFormats.UPC_A,
        Html5QrcodeSupportedFormats.UPC_E,
        Html5QrcodeSupportedFormats.CODE_128
      ];
    }

    const onDecoded = (decodedText, decodedResult) => {
      this.handleDecodedText(decodedText, decodedResult);
    };
    const onError = (errorMessage) => {
      this.onScanError(errorMessage);
    };

    try {
      // 1차 시도: HD 해상도 + 후면 카메라 + 연속 자동초점(continuous) 제약
      const hdConfig = {
        ...baseConfig,
        videoConstraints: {
          facingMode: { ideal: 'environment' },
          width: { ideal: 1280 },
          height: { ideal: 720 },
          focusMode: { ideal: 'continuous' }
        }
      };

      let usedHdConstraints = true;
      try {
        await this.html5QrCode.start(
          { facingMode: 'environment' },
          hdConfig,
          onDecoded,
          onError
        );
      } catch (primaryErr) {
        usedHdConstraints = false;
        console.warn('[ScannerEngine] HD/AF 제약 시작 실패, 기본 후면 카메라로 재시도:', primaryErr);
        await this.html5QrCode.start(
          { facingMode: 'environment' },
          baseConfig,
          onDecoded,
          onError
        );
      }

      this.isScanning = true;
      await this.applyCameraEnhancements_(usedHdConstraints);
    } catch (err) {
      this.isScanning = false;
      this.html5QrCode = null;
      throw new Error(`카메라 시작 실패: ${err.message || err}`);
    }
  }

  /**
   * [v15 실험] html5-qrcode의 qrbox·축소 캔버스를 우회하여
   * getUserMedia 후면 카메라 원본 영상을 BarcodeDetector.detect(video)로 직접 인식
   */
  async startDirectVideo_() {
    const diag = {
      mode: 'direct_video_detect',
      hasNativeBarcodeDetector: (typeof window !== 'undefined' && 'BarcodeDetector' in window),
      supportedFormats: [],
      ean13Supported: false,
      ean8Supported: false,
      cameraLabel: '',
      videoWidth: null,
      videoHeight: null,
      frameRate: null,
      focusSupportedModes: [],
      focusContinuousSupported: false,
      appliedFocusMode: null,
      zoomSupported: false,
      zoomRange: null,
      appliedZoom: null
    };

    if (!diag.hasNativeBarcodeDetector) {
      this.lastCameraDiagnostics = diag;
      throw new Error('현재 브라우저는 네이티브 BarcodeDetector API를 지원하지 않습니다. (Android Chrome에서 실행해 주세요)');
    }
    if (typeof navigator === 'undefined' || !navigator.mediaDevices || typeof navigator.mediaDevices.getUserMedia !== 'function') {
      this.lastCameraDiagnostics = diag;
      throw new Error('현재 브라우저는 getUserMedia 카메라 접근을 지원하지 않습니다.');
    }

    try {
      // 1. BarcodeDetector 지원 포맷(ean_13, ean_8 등) 실측 확인
      let supported = [];
      if (typeof window.BarcodeDetector.getSupportedFormats === 'function') {
        supported = await window.BarcodeDetector.getSupportedFormats();
      }
      diag.supportedFormats = Array.isArray(supported) ? supported.slice() : [];
      diag.ean13Supported = diag.supportedFormats.includes('ean_13');
      diag.ean8Supported = diag.supportedFormats.includes('ean_8');

      const desiredFormats = ['ean_13', 'ean_8', 'upc_a', 'upc_e', 'code_128'];
      const activeFormats = diag.supportedFormats.length > 0
        ? desiredFormats.filter(f => diag.supportedFormats.includes(f))
        : desiredFormats;
      if (activeFormats.length === 0) {
        this.lastCameraDiagnostics = diag;
        throw new Error(`BarcodeDetector가 EAN 바코드 포맷을 지원하지 않습니다: [${diag.supportedFormats.join(', ')}]`);
      }

      this.nativeDetector = new window.BarcodeDetector({ formats: activeFormats });

      // 2. 후면 카메라 고해상도(1080p -> 720p -> 기본) 스트림 획득
      let stream = null;
      const constraintCandidates = [
        { audio: false, video: { facingMode: { ideal: 'environment' }, width: { ideal: 1920 }, height: { ideal: 1080 }, focusMode: { ideal: 'continuous' } } },
        { audio: false, video: { facingMode: { ideal: 'environment' }, width: { ideal: 1280 }, height: { ideal: 720 } } },
        { audio: false, video: { facingMode: 'environment' } }
      ];
      let lastStreamErr = null;
      for (let i = 0; i < constraintCandidates.length; i++) {
        try {
          stream = await navigator.mediaDevices.getUserMedia(constraintCandidates[i]);
          if (stream) break;
        } catch (err) {
          lastStreamErr = err;
        }
      }
      if (!stream) {
        throw lastStreamErr || new Error('후면 카메라 스트림을 열 수 없습니다.');
      }

      // 다중 후면 렌즈 기기 방어: 만약 선택된 렌즈가 고정초점(continuous 미지원)이면 연속 AF 지원 후면 카메라 탐색
      let track = stream.getVideoTracks()[0];
      let caps = (track && typeof track.getCapabilities === 'function') ? (track.getCapabilities() || {}) : {};
      if (track && (!Array.isArray(caps.focusMode) || !caps.focusMode.includes('continuous')) &&
          typeof navigator.mediaDevices.enumerateDevices === 'function') {
        try {
          const devices = await navigator.mediaDevices.enumerateDevices();
          const rearCandidates = devices.filter(d =>
            d.kind === 'videoinput' &&
            d.deviceId &&
            d.deviceId !== (track.getSettings?.().deviceId || '') &&
            /back|rear|environment|후면/i.test(d.label || '')
          );
          for (let r = 0; r < rearCandidates.length; r++) {
            let altStream = null;
            try {
              altStream = await navigator.mediaDevices.getUserMedia({
                audio: false,
                video: { deviceId: { exact: rearCandidates[r].deviceId }, width: { ideal: 1920 }, height: { ideal: 1080 } }
              });
              const altTrack = altStream.getVideoTracks()[0];
              const altCaps = (altTrack && typeof altTrack.getCapabilities === 'function') ? (altTrack.getCapabilities() || {}) : {};
              if (Array.isArray(altCaps.focusMode) && altCaps.focusMode.includes('continuous')) {
                stream.getTracks().forEach(t => t.stop());
                stream = altStream;
                track = altTrack;
                caps = altCaps;
                break;
              }
              altStream.getTracks().forEach(t => t.stop());
            } catch (_) {
              if (altStream) altStream.getTracks().forEach(t => t.stop());
            }
          }
        } catch (_) {}
      }

      this.directStream = stream;

      // 3. 연속 자동초점(continuous) 및 선택적 줌 적용
      if (track) {
        diag.cameraLabel = track.label || '';
        if (Array.isArray(caps.focusMode)) {
          diag.focusSupportedModes = caps.focusMode.slice();
          diag.focusContinuousSupported = caps.focusMode.includes('continuous');
        }
        if (diag.focusContinuousSupported && typeof track.applyConstraints === 'function') {
          try {
            await track.applyConstraints({ advanced: [{ focusMode: 'continuous' }] });
          } catch (_) {}
        }
        if (caps.zoom && typeof caps.zoom === 'object' && typeof caps.zoom.max === 'number' && caps.zoom.max > 1) {
          diag.zoomSupported = true;
          diag.zoomRange = { min: caps.zoom.min || 1, max: caps.zoom.max, step: caps.zoom.step || 0.1 };
          if (this.preferredZoom > 1 && typeof track.applyConstraints === 'function') {
            const targetZ = Math.min(caps.zoom.max, Math.max(caps.zoom.min || 1, this.preferredZoom));
            try {
              await track.applyConstraints({ advanced: [{ zoom: targetZ }] });
            } catch (_) {}
          }
        }
      }

      // 4. <video> 엘리먼트 직접 마운트 (축소 캔버스 및 qrbox 미사용)
      if (typeof document !== 'undefined') {
        const container = document.getElementById(this.targetElementId);
        if (!container) throw new Error(`스캐너 영역(#${this.targetElementId})을 찾을 수 없습니다.`);
        container.innerHTML = '';
        const videoEl = document.createElement('video');
        videoEl.setAttribute('playsinline', 'true');
        videoEl.setAttribute('muted', 'true');
        videoEl.playsInline = true;
        videoEl.muted = true;
        videoEl.autoplay = true;
        videoEl.style.width = '100%';
        videoEl.style.maxHeight = '320px';
        videoEl.style.objectFit = 'cover';
        videoEl.style.display = 'block';
        videoEl.srcObject = stream;
        container.appendChild(videoEl);
        this.directVideoEl = videoEl;

        await new Promise((resolve, reject) => {
          let settled = false;
          const done = () => { if (!settled) { settled = true; resolve(); } };
          videoEl.onloadedmetadata = done;
          setTimeout(done, 1500);
          videoEl.onerror = (e) => { if (!settled) { settled = true; reject(e); } };
        });
        try { await videoEl.play(); } catch (_) {}
      }

      // 5. 실제 적용 해상도 및 초점 상태 기록
      if (track && typeof track.getSettings === 'function') {
        const s = track.getSettings() || {};
        if (s.width) diag.videoWidth = s.width;
        if (s.height) diag.videoHeight = s.height;
        if (s.frameRate) diag.frameRate = Math.round(s.frameRate);
        if (s.focusMode) diag.appliedFocusMode = s.focusMode;
        if (typeof s.zoom === 'number') diag.appliedZoom = +s.zoom.toFixed(2);
      }
      if (this.directVideoEl) {
        if (this.directVideoEl.videoWidth) diag.videoWidth = this.directVideoEl.videoWidth;
        if (this.directVideoEl.videoHeight) diag.videoHeight = this.directVideoEl.videoHeight;
      }

      this.lastCameraDiagnostics = diag;
      this.isScanning = true;
      this.directBusy = false;

      // 6. 원본 <video> 전체 프레임 직접 인식 루프 (BarcodeDetector.detect(video))
      const intervalMs = Math.max(60, Math.round(1000 / (this.fps || 12)));
      const scanTick = async () => {
        if (!this.isScanning || !this.nativeDetector) return;
        const v = this.directVideoEl;
        if (v && (v.readyState === undefined || v.readyState >= 2) && !this.directBusy) {
          this.directBusy = true;
          try {
            const results = await this.nativeDetector.detect(v);
            if (Array.isArray(results) && results.length > 0 && this.isScanning) {
              for (let i = 0; i < results.length; i++) {
                const raw = results[i] && results[i].rawValue;
                if (raw) {
                  this.handleDecodedText(raw, results[i]);
                }
              }
            }
          } catch (detectErr) {
            this.onScanError(detectErr?.message || String(detectErr));
          } finally {
            this.directBusy = false;
          }
        }
        if (this.isScanning) {
          this.directTimer = setTimeout(scanTick, intervalMs);
        }
      };
      this.directTimer = setTimeout(scanTick, intervalMs);
    } catch (err) {
      await this.stopDirectVideo_();
      this.lastCameraDiagnostics = diag;
      throw new Error(`카메라 직접 인식 시작 실패: ${err.message || err}`);
    }
  }

  async stopDirectVideo_() {
    this.isScanning = false;
    this.directBusy = false;
    if (this.directTimer) {
      clearTimeout(this.directTimer);
      this.directTimer = null;
    }
    if (this.directStream) {
      try {
        this.directStream.getTracks().forEach(t => t.stop());
      } catch (_) {}
      this.directStream = null;
    }
    if (this.directVideoEl) {
      try {
        this.directVideoEl.pause?.();
        this.directVideoEl.srcObject = null;
      } catch (_) {}
      this.directVideoEl = null;
    }
    if (typeof document !== 'undefined') {
      const container = document.getElementById(this.targetElementId);
      if (container) container.innerHTML = '';
    }
    this.nativeDetector = null;
  }
  /**
   * 실행 중인 카메라 트랙의 초점·줌 지원 여부 확인 후 안전 적용 및 실측 진단 수집
   */
  async applyCameraEnhancements_(usedHdConstraints = true) {
    const diag = {
      usedHdConstraints,
      hasNativeBarcodeDetector: (typeof window !== 'undefined' && 'BarcodeDetector' in window),
      focusSupportedModes: [],
      focusContinuousSupported: false,
      focusAppliedRequest: false,
      appliedFocusMode: null,
      zoomSupported: false,
      zoomRange: null,
      requestedZoom: this.preferredZoom,
      zoomAppliedRequest: false,
      appliedZoom: null,
      videoWidth: null,
      videoHeight: null,
      frameRate: null,
      viewWidth: null,
      viewHeight: null,
      decoderCanvasWidth: this.qrbox?.width || null,
      decoderCanvasHeight: this.qrbox?.height || null,
      cropDownscaleRatio: null
    };

    if (!this.html5QrCode) {
      this.lastCameraDiagnostics = diag;
      return diag;
    }

    try {
      const canGetCaps = typeof this.html5QrCode.getRunningTrackCapabilities === 'function';
      const canApply = typeof this.html5QrCode.applyVideoConstraints === 'function';
      const caps = canGetCaps ? (this.html5QrCode.getRunningTrackCapabilities() || {}) : {};

      // 1. 자동초점(focusMode: 'continuous') 지원 여부 확인 후 적용
      if (Array.isArray(caps.focusMode)) {
        diag.focusSupportedModes = caps.focusMode.slice();
        diag.focusContinuousSupported = caps.focusMode.includes('continuous');
      }
      if (diag.focusContinuousSupported && canApply) {
        try {
          await this.html5QrCode.applyVideoConstraints({
            advanced: [{ focusMode: 'continuous' }]
          });
          diag.focusAppliedRequest = true;
        } catch (focusErr) {
          console.warn('[ScannerEngine] 연속 자동 초점 적용 실패:', focusErr);
        }
      }

      // 2. 줌(zoom) 지원 여부 확인 후 안전 범위 클램핑 적용 (예: 1.5x)
      if (caps.zoom && typeof caps.zoom === 'object' && typeof caps.zoom.max === 'number' && caps.zoom.max > 1) {
        const minZ = typeof caps.zoom.min === 'number' ? caps.zoom.min : 1;
        const maxZ = caps.zoom.max;
        const stepZ = (typeof caps.zoom.step === 'number' && caps.zoom.step > 0) ? caps.zoom.step : 0.1;
        diag.zoomSupported = true;
        diag.zoomRange = { min: minZ, max: maxZ, step: stepZ };

        if (canApply && this.preferredZoom > 1) {
          let targetZoom = Math.min(maxZ, Math.max(minZ, this.preferredZoom));
          targetZoom = +(minZ + Math.round((targetZoom - minZ) / stepZ) * stepZ).toFixed(2);
          targetZoom = Math.min(maxZ, Math.max(minZ, targetZoom));
          diag.requestedZoom = targetZoom;
          try {
            await this.html5QrCode.applyVideoConstraints({
              advanced: [{ zoom: targetZoom }]
            });
            diag.zoomAppliedRequest = true;
          } catch (zoomErr) {
            console.warn('[ScannerEngine] 카메라 줌 적용 실패:', zoomErr);
          }
        }
      }

      // 3. 적용 후 실제 트랙 설정값(Settings) 및 DOM 비디오/캔버스 해상도 실측
      if (typeof this.html5QrCode.getRunningTrackSettings === 'function') {
        const settings = this.html5QrCode.getRunningTrackSettings() || {};
        if (settings.width) diag.videoWidth = settings.width;
        if (settings.height) diag.videoHeight = settings.height;
        if (settings.frameRate) diag.frameRate = Math.round(settings.frameRate);
        if (settings.focusMode) diag.appliedFocusMode = settings.focusMode;
        if (typeof settings.zoom === 'number') diag.appliedZoom = +settings.zoom.toFixed(2);
      }

      if (typeof document !== 'undefined') {
        const container = document.getElementById(this.targetElementId);
        if (container) {
          const videoEl = container.querySelector('video');
          if (videoEl) {
            if (videoEl.videoWidth) diag.videoWidth = videoEl.videoWidth;
            if (videoEl.videoHeight) diag.videoHeight = videoEl.videoHeight;
            if (videoEl.clientWidth) diag.viewWidth = videoEl.clientWidth;
            if (videoEl.clientHeight) diag.viewHeight = videoEl.clientHeight;
          }
          const canvasEl = container.querySelector('canvas');
          if (canvasEl && canvasEl.width && canvasEl.height) {
            diag.decoderCanvasWidth = canvasEl.width;
            diag.decoderCanvasHeight = canvasEl.height;
          }
          if (diag.videoWidth && diag.viewWidth && diag.decoderCanvasWidth) {
            diag.cropDownscaleRatio = +(diag.videoWidth / diag.viewWidth).toFixed(2);
          }
        }
      }
    } catch (e) {
      console.warn('[ScannerEngine] 카메라 진단 및 제약 적용 알림:', e);
    }

    this.lastCameraDiagnostics = diag;
    return diag;
  }

  /**
   * 최근 실행된 카메라 세션의 해상도·초점·줌·디코더 실측 진단 반환
   */
  getDiagnostics() {
    return this.lastCameraDiagnostics ? { ...this.lastCameraDiagnostics } : null;
  }

  /**
   * 디코딩 결과 필터링 및 디바운스
   */
  handleDecodedText(rawText, decodedResult) {
    if (!rawText) return;
    const cleanCode = String(rawText).trim();
    const now = Date.now();

    // 1. 동일 바코드 반복 인식 방지 (Cooldown 디바운스)
    if (cleanCode === this.lastScannedCode && (now - this.lastScannedTimestamp < this.cooldownMs)) {
      return;
    }

    // 2. 잘못된 번호 인식 방지: EAN-13 및 EAN-8 체크디지트 검사
    if (this.validateCheckDigit && cleanCode.length === 13 && EngineUtils?.validateEAN13) {
      const checkRes = EngineUtils.validateEAN13(cleanCode);
      if (!checkRes.valid) {
        console.warn(`[ScannerEngine] 잘못된 EAN-13 체크디지트 감지(Ghost read 차단): ${cleanCode}`, checkRes.error);
        return;
      }
    } else if (this.validateCheckDigit && cleanCode.length === 8 && EngineUtils?.validateEAN8) {
      const checkRes = EngineUtils.validateEAN8(cleanCode);
      if (!checkRes.valid) {
        console.warn(`[ScannerEngine] 잘못된 EAN-8 체크디지트 감지(Ghost read 차단): ${cleanCode}`, checkRes.error);
        return;
      }
    }

    this.lastScannedCode = cleanCode;
    this.lastScannedTimestamp = now;

    // 성공 콜백 호출
    this.onScanSuccess(cleanCode, decodedResult);
  }

  /**
   * 스캔 중지
   */
  async stop() {
    if (this.directVideoDetect || this.directStream || this.directVideoEl) {
      await this.stopDirectVideo_();
      return;
    }
    if (!this.isScanning || !this.html5QrCode) return;
    try {
      await this.html5QrCode.stop();
      this.html5QrCode.clear();
    } catch (e) {
      console.warn('[ScannerEngine] 스캐너 중지 알림:', e);
    } finally {
      this.isScanning = false;
      this.html5QrCode = null;
    }
  }
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = { ScannerEngine };
}
