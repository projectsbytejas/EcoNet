import pandas as pd

from sklearn.model_selection import train_test_split
from sklearn.tree import DecisionTreeClassifier
from sklearn.metrics import accuracy_score, classification_report
from sklearn.tree import plot_tree
import matplotlib.pyplot as plt
import joblib

df = pd.read_csv("dataset.csv")

X = df[["temperature", "humidity", "aqi"]]
y = df["label"]

X_train, X_test, y_train, y_test = train_test_split(
    X,
    y,
    test_size=0.2,
    random_state=42
)

model = DecisionTreeClassifier(
    max_depth=5,
    random_state=42
)

model.fit(X_train, y_train)

pred = model.predict(X_test)

print("Accuracy:", accuracy_score(y_test, pred))
print()
print(classification_report(y_test, pred))

plt.figure(figsize=(18,10))

plot_tree(
    model,
    feature_names=["temperature","humidity","aqi"],
    class_names=model.classes_,
    filled=True,
    rounded=True,
    fontsize=9
)

plt.tight_layout()
plt.savefig("decision_tree.png")
print("Saved decision_tree.png")
joblib.dump(model, "model.joblib")
print("Saved model.joblib")

print("\nFeature Importance")
for feature, importance in zip(X.columns, model.feature_importances_):
    print(f"{feature}: {importance:.3f}")