import sys

import joblib
from sklearn.tree import _tree

# Usage: python export_model.py [model_version] > ../EcoNetFW/EcoNet/model.h
MODEL_VERSION = sys.argv[1] if len(sys.argv) > 1 else "1.0"

# Load trained model
model = joblib.load("model.joblib")

feature_names = [
    "temperature",
    "humidity",
    "aqi"
]

tree = model.tree_


def recurse(node, depth=1):
    indent = "    " * depth

    if tree.feature[node] != _tree.TREE_UNDEFINED:

        feature = feature_names[tree.feature[node]]
        threshold = tree.threshold[node]

        print(f"{indent}if ({feature} <= {threshold:.2f}) {{")

        recurse(tree.children_left[node], depth + 1)

        print(f"{indent}}} else {{")

        recurse(tree.children_right[node], depth + 1)

        print(f"{indent}}}")

    else:

        prediction = model.classes_[tree.value[node][0].argmax()]

        print(f'{indent}return "{prediction}";')


print("#ifndef MODEL_H")
print("#define MODEL_H")
print(f'#define MODEL_VER "{MODEL_VERSION}"')
print()

print("String predictRisk(float temperature, float humidity, float aqi)")
print("{")

recurse(0)

print('    return "SAFE";  // unreachable fallback, keeps the compiler happy')
print("}")

print()
print("#endif")