"""Per-class evaluation of the EcoNet decision tree.

Uses the same data, split and settings as train_model.py, then saves a
confusion matrix image and prints precision/recall per class plus the size
of the exported model.h. Run from anywhere: python evaluate_model.py
"""
import os

import matplotlib
matplotlib.use("Agg")
import matplotlib.pyplot as plt
import pandas as pd
from sklearn.metrics import ConfusionMatrixDisplay, accuracy_score, classification_report, confusion_matrix
from sklearn.model_selection import train_test_split
from sklearn.tree import DecisionTreeClassifier

HERE = os.path.dirname(os.path.abspath(__file__))
LABELS = ["SAFE", "MODERATE", "ALERT"]

df = pd.read_csv(os.path.join(HERE, "dataset.csv"))
X = df[["temperature", "humidity", "aqi"]]
y = df["label"]

X_train, X_test, y_train, y_test = train_test_split(X, y, test_size=0.2, random_state=42)
model = DecisionTreeClassifier(max_depth=5, random_state=42).fit(X_train, y_train)
pred = model.predict(X_test)

print(f"Rows: {len(df)}  (train {len(X_train)}, test {len(X_test)})")
print("Class balance:", (df["label"].value_counts(normalize=True) * 100).round(1).to_dict())
print(f"Accuracy: {accuracy_score(y_test, pred):.4f}")
print(f"Tree: depth {model.get_depth()}, {model.get_n_leaves()} leaves")
print()
print(classification_report(y_test, pred, labels=LABELS, digits=3))

for path in (os.path.join(HERE, "..", "EcoNetFW", "EcoNet", "model.h"),
             os.path.join(HERE, "..", "EcoNetFW", "model.h")):
    if os.path.exists(path):
        print(f"model.h size: {os.path.getsize(path)} bytes")
        break

cm = confusion_matrix(y_test, pred, labels=LABELS)
fig, axes = plt.subplots(1, 2, figsize=(11, 4.6))
ConfusionMatrixDisplay(cm, display_labels=LABELS).plot(ax=axes[0], cmap="Blues", colorbar=False)
axes[0].set_title("Confusion matrix (counts)")
ConfusionMatrixDisplay(confusion_matrix(y_test, pred, labels=LABELS, normalize="true"),
                       display_labels=LABELS).plot(ax=axes[1], cmap="Blues", colorbar=False, values_format=".1%")
axes[1].set_title("Per-class recall (row-normalised)")
fig.suptitle(f"EcoNet decision tree, test accuracy {accuracy_score(y_test, pred):.1%}")
fig.tight_layout()
out = os.path.join(HERE, "confusion_matrix.png")
fig.savefig(out, dpi=160)
print("Saved", out)
