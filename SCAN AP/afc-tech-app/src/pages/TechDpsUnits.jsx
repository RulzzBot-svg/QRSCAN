import { Navigate, useParams } from "react-router-dom";

/** Old Unit DPS URL now opens Manual Mode for that hospital. */
export default function TechDpsUnits() {
  const { hospitalId } = useParams();
  return <Navigate to={`/buildings/${hospitalId}`} replace />;
}
