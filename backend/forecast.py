"""Observed history and gated quarterly report-activity forecasts."""
from datetime import date, datetime, timedelta
from functools import lru_cache
import json
import logging
from threading import Lock

from .spatial import NY, walking_parts

LOCK = Lock()


def unavailable(reason):
    return {"status":"insufficient_data", "level":None, "reason":reason}


def target_for(legs):
    periods = set()
    for leg in legs:
        if leg["role"] not in ("walk","access","exit"):
            continue
        for key in ("start","end"):
            dt = datetime.fromisoformat(leg[key]).astimezone(NY)
            periods.add((dt.year-2021)*4+(dt.month-1)//3-3)
    if len(periods)!=1:
        return None
    target = periods.pop()
    return target if target in (20,21) else None


@lru_cache(maxsize=1)
def snapshot():
    from ml.corridor import Observations
    import numpy as np
    with np.load("inference.npz", allow_pickle=False) as table:
        info = json.loads(str(table["models"]))
        models = {}
        for q,(model,method,enabled) in info.items():
            if method != "adaptive" or model["target"] != int(q):
                raise ValueError("Unexpected frozen model")
            models[int(q)] = model,method,table["ref"+q],set(enabled)
        return Observations(table),table["history"],models


def historical(samples, archive, reference, lookback=8):
    """A descriptive comparison with all NYC reference points for the same band."""
    from ml.corridor import percentiles
    from ml.corridor import summarize
    points,bands,weights = samples
    h = archive.count(points,bands,20-lookback,20)["count"]
    support = (archive.roads.query(points)[0]<=100) & (h.sum(axis=0)>0)
    ranks = percentiles(h[-4:].sum(axis=0),bands,reference)
    return summarize({"rank":ranks,"support":support},weights)


def stable_pair(results):
    if any(v["level"] is None for v in results):
        return unavailable("walking_coverage")
    if results[0]["level"]!=results[1]["level"]:
        return unavailable("unstable_band")
    return {"status":"available","level":("lower","typical","higher")[results[0]["level"]],
            "coverage":round(min(v["coverage"] for v in results),3)}


def prepare(route):
    """Serve observations even when the experimental forecast is unavailable."""
    from ml.corridor import sample
    archive,reference,_ = snapshot()
    parts = walking_parts(route["legs"])
    if not parts:
        return
    samples = [sample(parts,step=gap) for gap in (25,12.5)]
    observed = [historical(s,archive,reference,12) for s in samples]
    activity = stable_pair(observed)
    if activity["status"]=="available":
        # A partial walk earns no preference credit for its unmatched fraction.
        credit = min((1-item["rank"])*item["coverage"] for item in observed)
        activity.update(period_start="2025-10-01",period_end="2026-09-30",
                        basis="observed_reports",comparison="NYC street midpoints, same time band",
                        lower_activity_credit=round(float(credit),5),
                        outdoor_m=round(float(samples[0][2].sum()),1),support_quarters=12)
    route["report_activity"] = activity
    target = target_for(route["legs"])
    if target is None:
        route["forecast"] = unavailable("outside_window")
        return
    return target,archive,parts,samples


def projected(archive, model, method, reference, samples):
    from ml.paired import predict
    from ml.corridor import percentiles
    from ml.corridor import summarize
    points,bands,weights = samples
    q = model["target"]
    h,other = [archive.count(points,b,q-13,q-1)["count"] for b in (bands,1-bands)]
    prediction = predict(h,other,bands,model)[method]
    support = (archive.roads.query(points)[0]<=100) & (h.sum(axis=0)>0)
    values = dict(rank=percentiles(prediction,bands,reference),support=support,estimate=prediction)
    return summarize(values,weights),values


def stands_out(summary, route, meters):
    """Show only sustained local differences supported at both resolutions."""
    if meters < 75 or len(summary) != 2 or len(route) != 2:
        return False
    return all(
        part.get("level") == 2 and trip.get("level") is not None
        and part.get("rank", 0) >= .90
        and part.get("coverage", 0) >= .9
        and part.get("estimate", 0) >= trip.get("estimate", float("inf")) * 1.5
        and part.get("estimate", 0) >= trip.get("estimate", float("inf")) + 1
        for part, trip in zip(summary, route)
    )


def sections(parts, samples, outputs):
    """Keep OTP vertices and time breaks. Verify every colored section at both spacings."""
    import numpy as np
    from ml.corridor import xy
    from ml.corridor import summarize
    offsets = [0,0]
    pieces = []
    for band,line in parts:
        coords = np.asarray(line)
        lengths = np.linalg.norm(np.diff(xy(*coords.T),axis=0),axis=1)
        along = np.r_[0,lengths.cumsum()]
        size = along[-1]
        if size<=0:
            continue
        edges = np.linspace(0,size,int(np.ceil(size/150))+1)
        windows = []
        for k,gap in enumerate((25,12.5)):
            n = int(np.ceil(size/gap))
            centers = (np.arange(n)+.5)*(size/n)
            windows.append(offsets[k]+np.searchsorted(centers,edges))
            offsets[k] += n
        def point(s):
            return [float(np.interp(s,along,c)) for c in coords.T]
        for j,(lo,hi) in enumerate(zip(edges,edges[1:])):
            summary = []
            for k,window in enumerate(windows):
                part = slice(window[j],window[j+1])
                values = {key:v[part] for key,v in outputs[k][1].items()}
                summary.append(summarize(values,samples[k][2][part]))
            level = stable_pair(summary)["level"]
            geometry = [point(lo),*coords[(along>lo)&(along<hi)].tolist(),point(hi)]
            highlight = stands_out(summary, [v[0] for v in outputs], hi-lo)
            pieces.append(dict(level=level, band="night" if band else "day",
                               highlight=highlight, coordinates=geometry))
    if any(offsets[i]!=len(samples[i][0]) for i in range(2)):
        raise ValueError("Incorrect section alignment")
    return pieces


def run(route):
    from .spatial import borough
    from ml.paired import VERSION
    inputs = prepare(route)
    if inputs is None:
        return
    target,archive,parts,samples = inputs
    model,method,reference,enabled = snapshot()[2][target]
    # Check outdoor leg endpoints, including station gates. No score for unverified areas.
    if any(borough(list(point)) not in enabled for _,line in parts for point in (line[0],line[-1])):
        route["forecast"] = unavailable("area_validation")
        return
    outputs = [projected(archive,model,method,reference,s) for s in samples]
    summaries = [v[0] for v in outputs]
    result = stable_pair(summaries)
    if result["level"] is not None:
        cutoff = date.fromisoformat(model["cutoff"])-timedelta(days=1)
        credit = min((1-v["rank"])*v["coverage"] for v in summaries)
        result.update(model=VERSION,method=method,basis="predicted_reports",
            reference_streets=len(reference[0]),
            quarter=model["start"],period_start=model["start"],
            period_end=(date.fromisoformat(model["end"])-timedelta(days=1)).isoformat(),
            data_through=cutoff.isoformat(),outdoor_m=round(float(samples[0][2].sum()),1),
            lower_activity_credit=round(float(credit),5),rank=round(summaries[0]["rank"],5),
            estimate=round(summaries[0]["estimate"],3),
            fine_estimate=round(summaries[1]["estimate"],3),sections=sections(parts,samples,outputs))
    route["forecast"] = result


def add_forecasts(routes, runner=None):
    for route in routes:
        route["forecast"] = unavailable("model_unavailable")
        route["report_activity"] = unavailable("walking_coverage")
        if route.get("history",{}).get("status")!="available":
            route["forecast"] = unavailable("walking_coverage")
            continue
        try:
            # Serialize setup of native thread limits and initial artifact reads.
            with LOCK:
                (runner or run)(route)
        except Exception as error:
            # Keep written directions. Do not log addresses or coordinates.
            logging.getLogger(__name__).warning("Forecast unavailable (%s)",type(error).__name__)
