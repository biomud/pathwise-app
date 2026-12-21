import numpy as np
from scipy.spatial import cKDTree

MIN_SUPPORT = .85
MAX_SAMPLES = 5000


def xy(lon, lat):
    # Local planar approximation. Distances are for screening and aggregation only.
    return np.column_stack(((np.asarray(lon) + 74) * 84400,
                            (np.asarray(lat) - 40.7) * 111100))

def sample(parts, step=25):
    """Interpolate on each time-band polyline by cumulative length, in projected meters."""
    locations, bands, lengths = [], [], []
    total = 0
    for band, line in parts:
        coords = np.asarray(line, dtype=float)
        if (band not in (0,1) or coords.ndim!=2 or coords.shape[1]!=2
                or not np.isfinite(coords).all()):
            raise ValueError("Invalid sample")
        path = xy(coords[:,0],coords[:,1])
        distances = np.r_[0,np.linalg.norm(np.diff(path,axis=0),axis=1).cumsum()]
        size = int(np.ceil(distances[-1]/step))
        if size == 0:
            continue
        total += size
        if total > MAX_SAMPLES:
            raise ValueError("Path too long")
        weight = distances[-1]/size
        offsets = (np.arange(size)+.5)*weight
        locations.append(np.column_stack([np.interp(offsets,distances,axis) for axis in path.T]))
        bands.append(np.full(size,band,dtype=int))
        lengths.append(np.full(size,weight))
    if not total:
        raise ValueError("Empty walking geometry")
    return np.vstack(locations),np.concatenate(bands),np.concatenate(lengths)

def level(ranks):
    return np.where(ranks < 0.25, 0, np.where(ranks >= 0.75, 2, 1))


def percentiles(values, bands, reference):
    """Empirical midranks with separate development references by time band."""
    result = np.empty(len(values), dtype=float)
    for k in (0, 1):
        ref = reference[k]
        mask = bands == k
        test = values[mask]
        result[mask] = (np.searchsorted(ref,test,'left') + np.searchsorted(ref,test,'right')) / (2*len(ref))
    return result

def summarize(estimates, weights):
    valid = estimates["support"]
    coverage = float(np.average(valid,weights=weights))
    if coverage < MIN_SUPPORT:
        return {"coverage":coverage,"level":None}
    row = {key:float(np.average(value[valid],weights=weights[valid]))
           for key,value in estimates.items() if key!="support"}
    return {**row, "level":int(level(row["rank"])), "coverage":coverage}


class Observations:
    def __init__(self, table):
        self.roads = cKDTree(table['roads'])
        self.reports = cKDTree(table['reports'])
        self.quarters = table['quarters']
        self.band = table['bands']
        self.first = 7

    def count(self, points, bands, first, end):
        """Count each report once per local neighborhood. End is exclusive."""
        if first < self.first or end <= first or end > 20:
            raise ValueError("Unavailable quarters")
        n = len(points)
        hits = self.reports.query_ball_point(points, 100)
        pos = np.repeat(np.arange(n),[len(v) for v in hits])
        ids = np.concatenate(hits).astype(int)
        q = self.quarters[ids]
        selected = (q>=first) & (q<end) & (self.band[ids]==bands[pos])
        bins = (q[selected].astype(np.int64)-first)*n + pos[selected]
        return {"count":np.bincount(bins, minlength=n*(end-first)).reshape(end-first,n)}
