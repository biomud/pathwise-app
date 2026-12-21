import numpy as np

VERSION = "activity-v4"


def make_features(hist, other):
    """Residuals relative to the eight-quarter benchmark. Oldest quarter comes first."""
    if hist.shape!=other.shape or len(hist)!=8 or hist.ndim!=2:
        raise ValueError("Expected eight paired quarters ending at T-2")
    base, adjacent = hist.mean(axis=0), other.mean(axis=0)
    recent = hist[-4:].mean(axis=0)
    momentum = other[-4:].mean(axis=0)-adjacent
    same_season = (hist[1]+hist[5])/2
    contrasts = (np.ones_like(base), base, np.sqrt(base), recent-base,
                 hist[-2:].mean(axis=0)-recent, hist[-1]-hist[-2],
                 same_season-base, adjacent-base, momentum, np.sqrt(adjacent))
    raw = np.column_stack(contrasts)
    return np.column_stack([raw,raw/(1+base[:,None]/3)])


def predict(h, other, bands, model):
    if h.shape!=other.shape or h.shape!=(12,len(bands)) or not np.isin(bands,[0,1]).all():
        raise ValueError("Incomplete 12-quarter paired history")
    x = make_features(h[-8:],other[-8:])
    base = h[-8:].mean(axis=0)
    delta = np.empty_like(base,dtype=float)
    season = np.empty_like(delta)
    for k,params in enumerate(model["bands"]):
        idx = bands==k
        delta[idx] = x[idx]@params["beta"]
        season[idx] = params["season"]-1
    # Shrink seasonal changes in higher-volume areas. Keep a full year of
    # additional evidence as a modest long-window anchor in sparse areas.
    stable = 1/(1+base/5)
    shift = .65*season*base*stable
    longer = (h.mean(axis=0)-base)*stable
    # Use the longer series when counts are small. A four-quarter anchor
    # responds faster to large local changes in high-volume neighborhoods.
    recent = h[-4:].mean(axis=0)
    factor = 1/(1+(base/3)**2)
    pooled = base+.65*delta+.50*longer+shift
    # Small counts have a floor at zero. Damp positive extrapolation at the floor.
    conservative = np.minimum(pooled,base)+np.maximum(pooled-base,0)*np.minimum(base/.55,1.)
    prediction = recent+factor*(conservative-recent)
    if not np.isfinite(prediction).all():
        raise ValueError("Invalid forecast")
    return {"adaptive":prediction.clip(min=0)}
