"""adc-shape-v1 windows compatible with the existing Cloudflare learning endpoint."""
import math
from statistics import fmean

SAMPLES = 128
BANDS = [
    [(math.cos(math.tau*k*j/SAMPLES), math.sin(math.tau*k*j/SAMPLES)) for j in range(SAMPLES)]
    for k in (1, 2, 3, 4, 8)
]


def waveform(frame):
    voltage, current = frame.voltage, frame.current
    if len(voltage) != SAMPLES or len(current) != SAMPLES or max(map(abs, (*voltage, *current))) >= 32760:
        return None
    center_v, center_i = fmean(voltage), fmean(current)
    v = [x-center_v for x in voltage]
    i = [x-center_i for x in current]
    voltage_rms = math.sqrt(fmean(x*x for x in v))
    if voltage_rms <= 5:
        return None
    current_rms = math.sqrt(fmean(x*x for x in i))
    full_rms = math.sqrt(fmean(x*x for x in current))
    correlation = fmean(a*b for a,b in zip(v,i))/(voltage_rms*current_rms) if current_rms > 1e-6 else 0
    crest = max(map(abs,i))/current_rms if current_rms > 1e-6 else 0
    roughness = fmean((b-a)**2 for a,b in zip(i,i[1:]))/current_rms**2 if current_rms > 1e-6 else 0
    bands = []
    for weights in BANDS:
        re = sum(x*cosine for x,(cosine,_) in zip(i,weights))
        im = sum(x*sine for x,(_,sine) in zip(i,weights))
        bands.append(min(1, 2*(re*re+im*im)/(SAMPLES**2*current_rms**2)) if current_rms > 1e-6 else 0)
    return {"voltagePreviewADC": voltage, "currentPreviewADC": current,
            "values": [math.log1p(current_rms), math.log1p(full_rms), center_i/full_rms if full_rms > 1e-6 else 0,
                       crest, max(-1,min(1,correlation)), roughness, *bands, math.log1p(voltage_rms)]}
