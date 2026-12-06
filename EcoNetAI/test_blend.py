"""Checks for blend_real_data.py. Run: python test_blend.py"""
import os
import random
import tempfile

import pandas as pd

import blend_real_data as b

HERE = os.path.dirname(os.path.abspath(__file__))


def test_formula_matches_shipped_labels():
    # dataset_generator.py adds random noise to the risk, so a few rows near a
    # threshold differ. The formula must still agree on the large majority.
    df = pd.read_csv(os.path.join(HERE, "dataset.csv"))
    pred = [b.label_from_risk(b.risk_score(t, h, a)) for t, h, a in zip(df.temperature, df.humidity, df.aqi)]
    agree = sum(p == l for p, l in zip(pred, df.label)) / len(df)
    assert agree > 0.93, f"only {agree:.1%} agree"
    print(f"formula agrees with {agree:.1%} of shipped labels")


def test_pm25_conversion():
    assert b.pm25_to_aqi(0, "cpcb") == 0
    assert round(b.pm25_to_aqi(30, "cpcb")) == 50
    assert round(b.pm25_to_aqi(75, "cpcb")) == 150          # middle of the 61-90 band
    assert round(b.pm25_to_aqi(9.0, "epa")) == 50
    assert b.pm25_to_aqi(900, "cpcb") == 500
    values = [b.pm25_to_aqi(x, "cpcb") for x in range(0, 400, 5)]
    assert values == sorted(values), "conversion must never go down as PM2.5 goes up"


def make_real_file(path, n=300):
    random.seed(3)
    rows = []
    for _ in range(n):
        rows.append(dict(pm25=random.uniform(5, 180), temp=random.uniform(18, 38), rh=random.uniform(30, 95)))
    rows += [dict(pm25="", temp=25, rh=50), dict(pm25=40, temp="n/a", rh=50), dict(pm25=40, temp=25, rh=140)]   # bad rows
    pd.DataFrame(rows).to_csv(path, index=False)


def test_blend_end_to_end():
    with tempfile.TemporaryDirectory() as d:
        real = os.path.join(d, "real.csv")
        dataset = os.path.join(d, "dataset.csv")
        make_real_file(real)
        pd.read_csv(os.path.join(HERE, "dataset.csv")).to_csv(dataset, index=False)
        n_synth = len(pd.read_csv(dataset))

        merged = b.main(["--input", real, "--pm25", "pm25", "--temperature", "temp", "--humidity", "rh",
                         "--dataset", dataset])
        out = pd.read_csv(dataset)
        assert list(out.columns) == b.COLUMNS
        assert (out.scenario == "real").sum() == 300            # the 3 bad rows were dropped
        assert len(out) == n_synth + 300
        assert out.aqi.max() <= 200 and set(out.label) <= set(b.LABELS)
        assert os.path.exists(os.path.join(d, "dataset_synthetic.csv"))

        # running again replaces the real rows instead of stacking them
        b.main(["--input", real, "--pm25", "pm25", "--temperature", "temp", "--humidity", "rh", "--dataset", dataset])
        assert len(pd.read_csv(dataset)) == n_synth + 300

        # dry run writes nothing
        before = os.path.getmtime(dataset)
        b.main(["--input", real, "--pm25", "pm25", "--temperature", "temp", "--humidity", "rh",
                "--dataset", dataset, "--dry-run"])
        assert os.path.getmtime(dataset) == before


if __name__ == "__main__":
    for name, fn in list(globals().items()):
        if name.startswith("test_"):
            fn()
            print("ok", name)
