#ifndef MODEL_H
#define MODEL_H
#define MODEL_VER "1.1"

String predictRisk(float temperature, float humidity, float aqi)
{
    
    if (aqi <= 70.50) {
        if (temperature <= 30.35) {
            if (humidity <= 53.35) {
                if (aqi <= 61.50) {
                    if (temperature <= 27.75) {
                        return "SAFE";
                    } else {
                        return "MODERATE";
                    }
                } else {
                    if (temperature <= 24.75) {
                        return "SAFE";
                    } else {
                        return "MODERATE";
                    }
                }
            } else {
                if (aqi <= 59.50) {
                    if (humidity <= 55.95) {
                        return "SAFE";
                    } else {
                        return "SAFE";
                    }
                } else {
                    if (temperature <= 27.85) {
                        return "SAFE";
                    } else {
                        return "SAFE";
                    }
                }
            }
        } else {
            if (humidity <= 76.90) {
                if (humidity <= 69.85) {
                    return "MODERATE";
                } else {
                    if (temperature <= 32.60) {
                        return "MODERATE";
                    } else {
                        return "MODERATE";
                    }
                }
            } else {
                return "SAFE";
            }
        }
    } else {
        if (aqi <= 122.50) {
            if (temperature <= 36.25) {
                if (temperature <= 24.55) {
                    if (aqi <= 93.50) {
                        return "SAFE";
                    } else {
                        return "MODERATE";
                    }
                } else {
                    if (humidity <= 33.10) {
                        return "ALERT";
                    } else {
                        return "MODERATE";
                    }
                }
            } else {
                if (aqi <= 99.00) {
                    return "MODERATE";
                } else {
                    if (aqi <= 106.50) {
                        return "ALERT";
                    } else {
                        return "ALERT";
                    }
                }
            }
        } else {
            if (temperature <= 33.55) {
                if (temperature <= 32.05) {
                    return "MODERATE";
                } else {
                    if (humidity <= 52.50) {
                        return "ALERT";
                    } else {
                        return "MODERATE";
                    }
                }
            } else {
                if (humidity <= 49.85) {
                    return "ALERT";
                } else {
                    return "MODERATE";
                }
            }
        }
    }
    return "SAFE";
}

#endif
