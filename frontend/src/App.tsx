import { BrowserRouter, Navigate, Route, Routes } from 'react-router-dom';
import { Layout } from './components/Layout.tsx';
import { ProtectedRoute } from './components/ProtectedRoute.tsx';
import { AuthProvider } from './context/AuthContext.tsx';
import { AdminAdmitCardsPage } from './pages/AdminAdmitCardsPage.tsx';
import { AdminEvaluationPage } from './pages/AdminEvaluationPage.tsx';
import { ApplicationConfirmationPage } from './pages/ApplicationConfirmationPage.tsx';
import { ApplicationDetailPage } from './pages/ApplicationDetailPage.tsx';
import { ApplicationFormPage } from './pages/ApplicationFormPage.tsx';
import { ApplicationReviewPage } from './pages/ApplicationReviewPage.tsx';
import { DashboardPage } from './pages/DashboardPage.tsx';
import { DocumentUploadPage } from './pages/DocumentUploadPage.tsx';
import { LoginPage } from './pages/LoginPage.tsx';
import { ProfilePage } from './pages/ProfilePage.tsx';
import { RecruitmentDetailPage } from './pages/RecruitmentDetailPage.tsx';
import { RecruitmentsPage } from './pages/RecruitmentsPage.tsx';
import { RegisterPage } from './pages/RegisterPage.tsx';
import { SystemStatusPage } from './pages/SystemStatusPage.tsx';

export function App() {
  return (
    <BrowserRouter>
      <AuthProvider>
        <Routes>
          <Route element={<Layout />}>
            <Route path="/" element={<Navigate to="/recruitments" replace />} />
            <Route path="/status" element={<SystemStatusPage />} />
            <Route path="/admin" element={<AdminAdmitCardsPage />} />
            <Route path="/admin/admit-cards" element={<AdminAdmitCardsPage />} />
            <Route path="/admin/evaluation" element={<AdminEvaluationPage />} />
            <Route path="/scanning" element={<AdminEvaluationPage />} />
            <Route path="/register" element={<RegisterPage />} />
            <Route path="/login" element={<LoginPage />} />
            <Route path="/recruitments" element={<RecruitmentsPage />} />
            <Route path="/recruitments/:id" element={<RecruitmentDetailPage />} />

            <Route
              path="/dashboard"
              element={
                <ProtectedRoute>
                  <DashboardPage />
                </ProtectedRoute>
              }
            />
            <Route
              path="/profile"
              element={
                <ProtectedRoute>
                  <ProfilePage />
                </ProtectedRoute>
              }
            />
            <Route
              path="/applications/:id"
              element={
                <ProtectedRoute>
                  <ApplicationDetailPage />
                </ProtectedRoute>
              }
            />
            <Route
              path="/applications/:id/edit"
              element={
                <ProtectedRoute>
                  <ApplicationFormPage />
                </ProtectedRoute>
              }
            />
            <Route
              path="/applications/:id/documents"
              element={
                <ProtectedRoute>
                  <DocumentUploadPage />
                </ProtectedRoute>
              }
            />
            <Route
              path="/applications/:id/review"
              element={
                <ProtectedRoute>
                  <ApplicationReviewPage />
                </ProtectedRoute>
              }
            />
            <Route
              path="/applications/:id/confirmation"
              element={
                <ProtectedRoute>
                  <ApplicationConfirmationPage />
                </ProtectedRoute>
              }
            />
            <Route path="*" element={<Navigate to="/recruitments" replace />} />
          </Route>
        </Routes>
      </AuthProvider>
    </BrowserRouter>
  );
}

export default App;
