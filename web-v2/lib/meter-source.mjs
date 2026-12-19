// Source refers to how a reading was produced, independently of its calibration.
// Older desktop tools advertised a socket profile even for generated waveforms.
export const SIM_PROFILE = 'greenpower-simulator-v1';
export const SIM_PREFIX = 'gml-sim-';
export const simulatorDevice = id => typeof id === 'string' && /^gml-sim-[a-zA-Z0-9_-]{1,56}$/.test(id);
export function simulatedSession(id) {
  return typeof id === 'string' && (
    id.startsWith(SIM_PREFIX) ||
    /^pc-sim-[a-f0-9]{8}$/i.test(id) ||
    /^poll-washer-0[123]-(?:r\d+|[a-f0-9]{6})$/i.test(id) ||
    /^seed-washer-0[123]-\d+$/.test(id)
  );
}

export function readingSource(reading) {
  if (!reading) return 'unknown';
  if (simulatedSession(reading.session_id) || reading.profile === SIM_PROFILE ||
      reading.data_source === 'simulator' || reading.source === 'simulation_NOT_hardware') return 'simulator';
  if (reading.data_source === 'meter' || reading.source === 'pi_socket128_NOT_identity_verified') return 'meter';
  // Older live records retained the profile but discarded the sender's source.
  // An arbitrary CSV session or untagged history is not evidence of hardware.
  if (/^adc-shape-v1\|socket128\|(client|usb)\|/.test(reading.profile || '') &&
      /^[a-f\d]{8}-[a-f\d]{4}-4[a-f\d]{3}-[89ab][a-f\d]{3}-[a-f\d]{12}$/i.test(reading.session_id || '')) return 'meter';
  return 'unknown';
}
