import random
import pandas as pd

NUM_SAMPLES = 10000

rows = []

for _ in range(NUM_SAMPLES):

    # ---------------------------------
    # Choose environmental scenario
    # ---------------------------------

    scenario = random.choices(
        ["normal", "urban", "heatwave"],
        weights=[45, 35, 20]
    )[0]

    # ---------------------------------
    # NORMAL
    # ---------------------------------

    if scenario == "normal":

        temperature = round(random.uniform(20, 30), 1)
        humidity = round(random.uniform(55, 90), 1)

        aqi = random.randint(20, 70)

    # ---------------------------------
    # URBAN
    # ---------------------------------

    elif scenario == "urban":

        temperature = round(random.uniform(25, 36), 1)
        humidity = round(random.uniform(35, 75), 1)

        aqi = random.randint(60, 120)

    # ---------------------------------
    # HEATWAVE
    # ---------------------------------

    else:

        temperature = round(random.uniform(34, 42), 1)
        humidity = round(random.uniform(20, 45), 1)

        aqi = random.randint(110, 190)

    # ---------------------------------
    # Add sensor noise
    # ---------------------------------

    temperature += random.uniform(-0.5, 0.5)
    humidity += random.uniform(-2, 2)
    aqi += random.randint(-5, 5)

    humidity = max(20, min(95, humidity))
    aqi = max(10, min(200, aqi))

    # ---------------------------------
    # Risk score
    # ---------------------------------

    aqi_score = aqi / 200

    temp_score = (temperature - 20) / 22

    dryness = (100 - humidity) / 100

    risk = (
        0.50 * aqi_score +
        0.25 * temp_score +
        0.25 * dryness
    )

    # ---------------------------------
    # Environmental interactions
    # ---------------------------------

    if temperature > 37 and humidity < 35:
        risk += 0.12

    if aqi > 150:
        risk += 0.08

    if humidity > 80 and aqi < 60:
        risk -= 0.05

    risk += random.uniform(-0.03, 0.03)

    risk = max(0, min(1, risk))

    # ---------------------------------
    # Label
    # ---------------------------------

    if risk < 0.35:
        label = "SAFE"

    elif risk < 0.60:
        label = "MODERATE"

    else:
        label = "ALERT"

    rows.append([
        round(temperature, 1),
        round(humidity, 1),
        int(aqi),
        round(risk * 100, 2),
        label,
        scenario
    ])

df = pd.DataFrame(
    rows,
    columns=[
        "temperature",
        "humidity",
        "aqi",
        "risk_score",
        "label",
        "scenario"
    ]
)

df.to_csv("dataset.csv", index=False)

print(df.head())

print("\nScenario Distribution")
print(df["scenario"].value_counts())

print("\nLabel Distribution")
print(df["label"].value_counts())

print("\nRisk Score Statistics")
print(df["risk_score"].describe())

print("\nDataset saved as dataset.csv")