import { BrowserRouter, Navigate, Route, Routes } from 'react-router'
import { AuthProvider } from './auth/AuthContext.jsx'
import { RequireAuth } from './auth/RequireAuth.jsx'
import { LoginPage } from './pages/LoginPage.jsx'
import { HomePage } from './pages/HomePage.jsx'
import { PoPage } from './pages/PoPage.jsx'

export default function App() {
  return (
    <BrowserRouter>
      <AuthProvider>
        <Routes>
          <Route path="/login" element={<LoginPage />} />
          <Route path="/" element={<RequireAuth><HomePage /></RequireAuth>} />
          <Route path="/pos/new" element={<RequireAuth><PoPage /></RequireAuth>} />
          <Route path="/pos/:id" element={<RequireAuth><PoPage /></RequireAuth>} />
          <Route path="*" element={<Navigate to="/" replace />} />
        </Routes>
      </AuthProvider>
    </BrowserRouter>
  )
}
