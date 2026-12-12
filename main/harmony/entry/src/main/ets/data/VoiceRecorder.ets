import { audio } from '@kit.AudioKit';
import { abilityAccessCtrl, common } from '@kit.AbilityKit';

/**
 * 编辑页语音输入：录 16k / 单声道 / 16bit PCM，结束时补 WAV 头交给中枢转写。
 * 只负责采集与封装，不落盘；权限在 start 时申请。
 */
export class VoiceRecorder {
  private static capturer: audio.AudioCapturer | null = null;
  private static chunks: ArrayBuffer[] = [];
  private static recording: boolean = false;

  static isRecording(): boolean {
    return VoiceRecorder.recording;
  }

  static async start(context: common.UIAbilityContext): Promise<void> {
    if (VoiceRecorder.recording) return;
    const atManager = abilityAccessCtrl.createAtManager();
    const result = await atManager.requestPermissionsFromUser(context, ['ohos.permission.MICROPHONE']);
    const granted = result.authResults.length > 0 && result.authResults[0] === 0;
    if (!granted) throw new Error('没有麦克风权限，请到系统设置里允许 Engram 使用麦克风');

    const options: audio.AudioCapturerOptions = {
      streamInfo: {
        samplingRate: audio.AudioSamplingRate.SAMPLE_RATE_16000,
        channels: audio.AudioChannel.CHANNEL_1,
        sampleFormat: audio.AudioSampleFormat.SAMPLE_FORMAT_S16LE,
        encodingType: audio.AudioEncodingType.ENCODING_TYPE_RAW
      },
      capturerInfo: {
        source: audio.SourceType.SOURCE_TYPE_VOICE_RECOGNITION,
        capturerFlags: 0
      }
    };
    const capturer = await audio.createAudioCapturer(options);
    VoiceRecorder.capturer = capturer;
    VoiceRecorder.chunks = [];
    VoiceRecorder.recording = true;
    capturer.on('readData', (buffer: ArrayBuffer): void => {
      if (!VoiceRecorder.recording) return;
      // 复制一份：系统可能复用同一块缓冲。
      VoiceRecorder.chunks.push(buffer.slice(0));
    });
    await capturer.start();
  }

  /** 停止并把 PCM 加上 WAV 头返回；没有采集到数据时返回空。 */
  static async stop(): Promise<ArrayBuffer> {
    const capturer = VoiceRecorder.capturer;
    VoiceRecorder.recording = false;
    VoiceRecorder.capturer = null;
    if (capturer !== null) {
      try {
        await capturer.stop();
      } catch (e) {
        // 已经停止时忽略
      }
      try {
        capturer.off('readData');
      } catch (e) {
        // 忽略
      }
      try {
        await capturer.release();
      } catch (e) {
        // 忽略
      }
    }
    const chunks = VoiceRecorder.chunks;
    VoiceRecorder.chunks = [];
    let total = 0;
    for (const chunk of chunks) total += chunk.byteLength;
    if (total === 0) return new ArrayBuffer(0);
    const pcm = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      pcm.set(new Uint8Array(chunk), offset);
      offset += chunk.byteLength;
    }
    return VoiceRecorder.wrapWav(pcm);
  }

  static async cancel(): Promise<void> {
    VoiceRecorder.chunks = [];
    await VoiceRecorder.stop();
  }

  private static wrapWav(pcm: Uint8Array): ArrayBuffer {
    const sampleRate = 16000;
    const channels = 1;
    const bitsPerSample = 16;
    const dataSize = pcm.byteLength;
    const buffer = new ArrayBuffer(44 + dataSize);
    const view = new DataView(buffer);
    VoiceRecorder.writeAscii(view, 0, 'RIFF');
    view.setUint32(4, 36 + dataSize, true);
    VoiceRecorder.writeAscii(view, 8, 'WAVE');
    VoiceRecorder.writeAscii(view, 12, 'fmt ');
    view.setUint32(16, 16, true);
    view.setUint16(20, 1, true); // PCM
    view.setUint16(22, channels, true);
    view.setUint32(24, sampleRate, true);
    view.setUint32(28, sampleRate * channels * bitsPerSample / 8, true);
    view.setUint16(32, channels * bitsPerSample / 8, true);
    view.setUint16(34, bitsPerSample, true);
    VoiceRecorder.writeAscii(view, 36, 'data');
    view.setUint32(40, dataSize, true);
    new Uint8Array(buffer, 44).set(pcm);
    return buffer;
  }

  private static writeAscii(view: DataView, offset: number, text: string): void {
    for (let i = 0; i < text.length; i++) {
      view.setUint8(offset + i, text.charCodeAt(i));
    }
  }
}
