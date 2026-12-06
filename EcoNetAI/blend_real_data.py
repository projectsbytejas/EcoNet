"""Blend real air-quality measurements into the training dataset.

The shipped dataset.csv is synthetic. This script takes a CSV of real readings
(for example a download from OpenAQ, a CPCB station, or your own logger),
converts it to the columns the model uses, labels each row, and adds it to
dataset.csv so train_model.py can learn from realistic inputs.

IMPORTANT: real data rarely comes with SAFE/MODERATE/ALERT labels. The labels
here come from the SAME risk formula dataset_generator.py uses, so the model
still learns that formula. What real data adds is realistic temperature,
humidity and AQI combinations, not independent ground truth. If you have
labels from an expert or an official advisory, put them in a "label" column and
pass --label-column label to use them instead.

Examples
  # PM2.5 in ug/m3 -> Indian AQI scale
  python blend_real_data.py --input bengaluru.csv --pm25 pm25 --temperature temp --humidity rh --scale cpcb

  # the file already has an AQI column
  python blend_real_data.py --input station.csv --aqi aqi --temperature t --humidity h

  # check what would happen without writing anything
  python blend_real_data.py --input station.csv --aqi aqi --temperature t --humidity h --dry-run

Then retrain and export:
  python train_model.py && python evaluate_model.py
  python export_model.py 1.2 > ../EcoNetFW/EcoNet/model.h
"""
import argparse
import os
import shutil
import sys

import pandas as pd

HERE = os.path.dirname(os.path.abspath(__file__))
LABELS = ["SAFE", "MODERATE", "ALERT"]
COLUMNS = ["temperature", "humidity", "aqi", "risk_score", "label", "scenario"]

# (pm2.5 upper bound in ug/m3, AQI at that bound). Linear inside each band.
# Check these against the current standard before relying on them.
BREAKPOINTS = {
    "cpcb": [(30, 50), (60, 100), (90, 200), (120, 300), (250, 400), (500, 500)],
    "epa":  [(9.0, 50), (35.4, 100), (55.4, 150), (125.4, 200), (225.4, 300), (325.4, 500)],
}


def pm25_to_aqi(pm25, scale="cpcb"):
    points = [(0.0, 0.0)] + [(float(c), float(a)) for c, a in BREAKPOINTS[scale]]
    for (c0, a0), (c1, a1) in zip(points, points[1:]):
        if pm25 <= c1:
            return a0 + (a1 - a0) * (pm25 - c0) / (c1 - c0)
    return points[-1][1]


def risk_score(temperature, humidity, aqi):
    """Same formula as dataset_generator.py, without its random noise terms."""
    risk = 0.50 * (aqi / 200) + 0.25 * ((temperature - 20) / 22) + 0.25 * ((100 - humidity) / 100)
    if temperature > 37 and humidity < 35:
        risk += 0.12
    if aqi > 150:
        risk += 0.08
    if humidity > 80 and aqi < 60:
        risk -= 0.05
    return max(0.0, min(1.0, risk))


def label_from_risk(risk):
    if risk < 0.35:
        return "SAFE"
    if risk < 0.60:
        return "MODERATE"
    return "ALERT"


def build_rows(df, args):
    out = pd.DataFrame()
    out["temperature"] = pd.to_numeric(df[args.temperature], errors="coerce")
    out["humidity"] = pd.to_numeric(df[args.humidity], errors="coerce")
    if args.aqi:
        out["aqi"] = pd.to_numeric(df[args.aqi], errors="coerce")
    else:
        out["aqi"] = pd.to_numeric(df[args.pm25], errors="coerce").map(
            lambda v: pm25_to_aqi(v, args.scale) if pd.notna(v) and v >= 0 else float("nan"))
    if args.label_column:
        out["label"] = df[args.label_column].astype(str).str.upper().str.strip()

    before = len(out)
    out = out.dropna(subset=["temperature", "humidity", "aqi"] + (["label"] if args.label_column else []))

    # Keep inside the ranges the model was trained on and the sensors can report.
    out = out[out["temperature"].between(-10, 60) & out["humidity"].between(0, 100) & (out["aqi"] >= 0)]
    out["aqi"] = out["aqi"].clip(upper=200).round().astype(int)   # dataset.csv tops out at 200
    out["temperature"] = out["temperature"].round(1)
    out["humidity"] = out["humidity"].round(1)

    out["risk_score"] = [round(risk_score(t, h, a) * 100, 2)
                         for t, h, a in zip(out["temperature"], out["humidity"], out["aqi"])]
    if not args.label_column:
        out["label"] = [label_from_risk(r / 100) for r in out["risk_score"]]
    else:
        bad = ~out["label"].isin(LABELS)
        if bad.any():
            sys.exit(f"{bad.sum()} rows have a label outside {LABELS}; fix the file or drop --label-column.")
    out["scenario"] = "real"
    return out[COLUMNS], before


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--input", required=True, help="CSV of real readings")
    ap.add_argument("--temperature", required=True, help="temperature column (deg C)")
    ap.add_argument("--humidity", required=True, help="relative humidity column (%%)")
    ap.add_argument("--aqi", help="column that already holds an AQI value (0-500)")
    ap.add_argument("--pm25", help="PM2.5 column (ug/m3), converted to AQI")
    ap.add_argument("--scale", choices=sorted(BREAKPOINTS), default="cpcb", help="PM2.5 to AQI scale (default cpcb)")
    ap.add_argument("--label-column", help="use this column as the label instead of the risk formula")
    ap.add_argument("--repeat", type=int, default=1, help="add each real row this many times (weights real data up)")
    ap.add_argument("--dataset", default=os.path.join(HERE, "dataset.csv"))
    ap.add_argument("--dry-run", action="store_true", help="show the result, write nothing")
    args = ap.parse_args(argv)

    if bool(args.aqi) == bool(args.pm25):
        ap.error("give exactly one of --aqi or --pm25")

    real, before = build_rows(pd.read_csv(args.input), args)
    if real.empty:
        sys.exit("No usable rows after cleaning. Check the column names and units.")

    print(f"Real rows: {len(real)} usable of {before}")
    print("Labels:", real["label"].value_counts().to_dict())

    base = pd.read_csv(args.dataset) if os.path.exists(args.dataset) else pd.DataFrame(columns=COLUMNS)
    base = base[base["scenario"] != "real"]            # re-running replaces the old real rows
    merged = pd.concat([base] + [real] * max(1, args.repeat), ignore_index=True)
    print(f"Dataset: {len(base)} synthetic + {len(real) * max(1, args.repeat)} real = {len(merged)} rows")

    if args.dry_run:
        print("Dry run: nothing written.")
        return merged

    backup = os.path.join(os.path.dirname(args.dataset), "dataset_synthetic.csv")
    if not os.path.exists(backup) and os.path.exists(args.dataset):
        shutil.copyfile(args.dataset, backup)
        print(f"Saved the original as {os.path.basename(backup)}")
    merged.to_csv(args.dataset, index=False)
    print(f"Wrote {args.dataset}")
    print("Next: python train_model.py && python evaluate_model.py")
    return merged


if __name__ == "__main__":
    main()
